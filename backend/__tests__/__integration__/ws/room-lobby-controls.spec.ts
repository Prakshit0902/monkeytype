import http from "http";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ObjectId } from "mongodb";
import type { DecodedIdToken } from "firebase-admin/auth";
import { WebSocket } from "ws";
import { ServerRoomWsMessage } from "@monkeytype/contracts/room-ws";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import * as RoomDal from "../../../src/dal/room";
import * as UserDal from "../../../src/dal/user";
import * as Configuration from "../../../src/init/configuration";
import * as DB from "../../../src/init/db";
import { getConnection } from "../../../src/init/redis";
import * as AuthUtil from "../../../src/utils/auth";
import { canStartRoom } from "../../../src/ws/handlers/lobby";
import {
  closeWebSocketServer,
  initWebSocketServer,
} from "../../../src/ws/server";
import { redisSetup } from "../redis";

const baseConfig: RoomConfig = {
  mode: "time",
  mode2: "60",
  language: "english",
  punctuation: false,
  numbers: false,
  difficulty: "normal",
  stopOnError: "off",
  maxPlayers: 4,
};

type BufferedSocket = {
  ws: WebSocket;
  nextMessage: <T extends ServerRoomWsMessage["type"]>(
    type?: T,
    timeoutMs?: number,
  ) => Promise<Extract<ServerRoomWsMessage, { type: T }>>;
  close: () => Promise<void>;
};

async function openClient(port: number): Promise<BufferedSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue: ServerRoomWsMessage[] = [];
  const waiters: ((msg: ServerRoomWsMessage) => void)[] = [];

  ws.on("message", (raw) => {
    const text =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString("utf8")
            : raw.toString("utf8");
    const parsed = JSON.parse(text) as ServerRoomWsMessage;
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      waiter(parsed);
    } else {
      queue.push(parsed);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const nextRawMessage = async (
    timeoutMs = 3000,
  ): Promise<ServerRoomWsMessage> => {
    const queued = queue.shift();
    if (queued !== undefined) {
      return queued;
    }
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
      }, timeoutMs);
      const onMsg = (msg: ServerRoomWsMessage): void => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  return {
    ws,
    nextMessage: async <T extends ServerRoomWsMessage["type"]>(
      type?: T,
      timeoutMs = 3000,
    ): Promise<Extract<ServerRoomWsMessage, { type: T }>> => {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out waiting for message type "${String(type)}"`,
          );
        }
        const msg = await nextRawMessage(remaining);
        if (type === undefined || msg.type === type) {
          return msg as Extract<ServerRoomWsMessage, { type: T }>;
        }
      }
    },
    close: async (): Promise<void> => {
      if (
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING
      ) {
        return;
      }
      ws.close(1000, "Test cleanup");
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        setTimeout(resolve, 500);
      });
    },
  };
}

async function createAndJoin(
  port: number,
  name: string,
  roomId: string,
  openSockets: BufferedSocket[],
  createdUids: string[],
): Promise<{ uid: string; client: BufferedSocket }> {
  const uid = new ObjectId().toHexString();
  createdUids.push(uid);
  await UserDal.addUser(name, `${uid}@example.com`, uid);

  const client = await openClient(port);
  openSockets.push(client);
  client.ws.send(JSON.stringify({ type: "auth", token: uid }));
  await client.nextMessage("hello");
  client.ws.send(JSON.stringify({ type: "join-room", roomId }));
  await client.nextMessage("room-snapshot");

  return { uid, client };
}

describe("Room Lobby Controls (update-config & set-ready)", () => {
  let httpServer: http.Server;
  let wss: ReturnType<typeof initWebSocketServer>;
  let port: number;
  const openSockets: BufferedSocket[] = [];
  const createdUids: string[] = [];
  const createdRooms: { roomId: string; code: string }[] = [];

  const createTrackedRoom = async (
    uid: string,
  ): Promise<{ roomId: string; code: string }> => {
    const created = await RoomDal.createRoom({
      uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });
    createdRooms.push({ roomId: created.roomId, code: created.code });
    return created;
  };

  const createTrackedUser = async (name: string): Promise<string> => {
    const uid = new ObjectId().toHexString();
    createdUids.push(uid);
    await UserDal.addUser(name, `${uid}@example.com`, uid);
    return uid;
  };

  beforeAll(async () => {
    await redisSetup();

    const cfg = structuredClone(await Configuration.getCachedConfiguration());
    cfg.rooms = {
      ...cfg.rooms,
      enabled: true,
      maxPlayersPerRoom: 8,
      emptyRoomTtlSeconds: 120,
      activeRoomTtlSeconds: 900,
      validModeRules: [
        {
          language: "(english|spanish)",
          mode: "time",
          mode2: "(15|30|60|120)",
        },
        { language: "english", mode: "words", mode2: "(10|25|50|100)" },
      ],
    };
    vi.spyOn(Configuration, "getCachedConfiguration").mockResolvedValue(cfg);

    vi.spyOn(AuthUtil, "verifyIdToken").mockImplementation(async (token) => {
      return {
        uid: token,
        aud: "test",
        auth_time: 100,
        exp: 9999999999,
        iat: 100,
        iss: "test",
        sub: token,
        firebase: {
          identities: {},
          sign_in_provider: "custom",
        },
      } satisfies DecodedIdToken;
    });

    httpServer = http.createServer();
    wss = initWebSocketServer(httpServer, {
      authTimeoutMs: 500,
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 10000,
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        port = typeof addr === "object" && addr !== null ? addr.port : 0;
        resolve();
      });
    });
  });

  afterEach(async () => {
    while (openSockets.length > 0) {
      const sock = openSockets.pop();
      await sock?.close();
    }
    const conn = getConnection();
    if (conn !== null) {
      const keysToDelete: string[] = [];
      for (const r of createdRooms.splice(0, createdRooms.length)) {
        keysToDelete.push(
          RoomDal.roomMetaKey(r.roomId),
          RoomDal.roomParticipantsKey(r.roomId),
          RoomDal.roomOrderKey(r.roomId),
          RoomDal.roomCodeKey(r.code),
        );
      }
      for (const uid of createdUids) {
        keysToDelete.push(RoomDal.userActiveRoomKey(uid));
      }
      if (keysToDelete.length > 0) {
        await conn.del(...keysToDelete);
      }
    }
    if (createdUids.length > 0) {
      const uidsToDelete = createdUids.splice(0, createdUids.length);
      await DB.collection("users").deleteMany({ uid: { $in: uidsToDelete } });
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeWebSocketServer(wss);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  it("rejects non-host update-config with NOT_HOST", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    const guest = await createAndJoin(
      port,
      "Guest",
      created.roomId,
      openSockets,
      createdUids,
    );

    guest.client.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode2: "30" },
      }),
    );

    const err = await guest.client.nextMessage("error");
    expect(err.code).toBe("NOT_HOST");
  });

  it("updates config as host and resets all participants ready flags to false", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    const guest = await createAndJoin(
      port,
      "Guest",
      created.roomId,
      openSockets,
      createdUids,
    );

    hostClient.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    guest.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));

    await hostClient.nextMessage("participant-ready");
    await hostClient.nextMessage("participant-ready");
    await guest.client.nextMessage("participant-ready");
    await guest.client.nextMessage("participant-ready");

    const beforeEditSnap = await RoomDal.getRoomSnapshot(created.roomId);
    if (beforeEditSnap === null) {
      throw new Error("Expected room snapshot before config update");
    }
    expect(canStartRoom(beforeEditSnap)).toBe(true);

    const updatedConfig: RoomConfig = {
      ...baseConfig,
      mode: "words",
      mode2: "50",
      punctuation: true,
    };
    hostClient.ws.send(
      JSON.stringify({ type: "update-config", config: updatedConfig }),
    );

    const hostCfgEvent = await hostClient.nextMessage("config-updated");
    const guestCfgEvent = await guest.client.nextMessage("config-updated");

    expect(hostCfgEvent.config).toEqual(updatedConfig);
    expect(hostCfgEvent.resetReady).toBe(true);
    expect(guestCfgEvent.config).toEqual(updatedConfig);

    const afterEditSnap = await RoomDal.getRoomSnapshot(created.roomId);
    if (afterEditSnap === null) {
      throw new Error("Expected room snapshot after config update");
    }
    expect(afterEditSnap.config).toEqual(updatedConfig);
    expect(afterEditSnap.participants.every((p) => !p.ready)).toBe(true);
    expect(afterEditSnap.participants.every((p) => p.status === "joined")).toBe(
      true,
    );
    expect(canStartRoom(afterEditSnap)).toBe(false);
  });

  it("rejects disallowed modes, zen, and maxPlayers exceeding server limit", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    // 1) zen rejected at WS schema / handler level
    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode: "zen", mode2: "zen" },
      }),
    );
    const zenErr = await hostClient.nextMessage("error");
    expect(zenErr.code).toBe("INVALID_STATE");

    // 2) exceeding maxPlayersPerRoom (8) rejected with INVALID_CONFIG
    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, maxPlayers: 12 },
      }),
    );
    const maxErr = await hostClient.nextMessage("error");
    expect(maxErr.code).toBe("INVALID_CONFIG");

    // 3) violating validModeRules (quote mode not in rules) rejected with INVALID_CONFIG
    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode: "quote", mode2: "42" },
      }),
    );
    const ruleErr = await hostClient.nextMessage("error");
    expect(ruleErr.code).toBe("INVALID_CONFIG");
  });

  it("handles concurrent set-ready updates from two players without clobbering", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    const guest = await createAndJoin(
      port,
      "Guest",
      created.roomId,
      openSockets,
      createdUids,
    );

    // Fire concurrently
    hostClient.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    guest.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));

    const r1 = await hostClient.nextMessage("participant-ready");
    const r2 = await hostClient.nextMessage("participant-ready");
    expect(new Set([r1.uid, r2.uid])).toEqual(new Set([hostUid, guest.uid]));
    expect(r1.ready).toBe(true);
    expect(r2.ready).toBe(true);

    const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
    expect(
      snapshot?.participants.every((p) => p.ready && p.status === "ready"),
    ).toBe(true);
  });

  it("rejects set-ready and update-config when room state is not idle", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    const conn = getConnection();
    if (conn === null) throw new Error("Redis not connected");
    await conn.hset(RoomDal.roomMetaKey(created.roomId), "state", "competing");

    hostClient.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    const errReady = await hostClient.nextMessage("error");
    expect(errReady.code).toBe("INVALID_STATE");

    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode2: "30" },
      }),
    );
    const errCfg = await hostClient.nextMessage("error");
    expect(errCfg.code).toBe("INVALID_STATE");
  });

  it("rejects shrinking maxPlayers below current participant count with INVALID_CONFIG", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    await createAndJoin(
      port,
      "Guest1",
      created.roomId,
      openSockets,
      createdUids,
    );
    await hostClient.nextMessage("participant-joined");

    await createAndJoin(
      port,
      "Guest2",
      created.roomId,
      openSockets,
      createdUids,
    );
    await hostClient.nextMessage("participant-joined");

    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, maxPlayers: 2 },
      }),
    );

    const err = await hostClient.nextMessage("error");
    expect(err.code).toBe("INVALID_CONFIG");

    const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
    expect(snapshot?.config.maxPlayers).toBe(baseConfig.maxPlayers);
  });

  it("allows new host to edit config after host transfer and rejects former host", async () => {
    const hostUid = await createTrackedUser("Host");
    const created = await createTrackedRoom(hostUid);

    const hostClient = await openClient(port);
    openSockets.push(hostClient);
    hostClient.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await hostClient.nextMessage("hello");
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await hostClient.nextMessage("room-snapshot");

    const guest = await createAndJoin(
      port,
      "Guest",
      created.roomId,
      openSockets,
      createdUids,
    );

    hostClient.ws.send(JSON.stringify({ type: "leave-room" }));
    const hostChanged = await guest.client.nextMessage("host-changed");
    expect(hostChanged.hostUid).toBe(guest.uid);

    // Former host rejoins as non-host
    hostClient.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    const rejoinSnap = await hostClient.nextMessage("room-snapshot");
    expect(rejoinSnap.snapshot.hostUid).toBe(guest.uid);

    // Former host is rejected
    hostClient.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode2: "60" },
      }),
    );
    const err = await hostClient.nextMessage("error");
    expect(err.code).toBe("NOT_HOST");

    // New host succeeds and both clients receive config-updated
    guest.client.ws.send(
      JSON.stringify({
        type: "update-config",
        config: { ...baseConfig, mode2: "60" },
      }),
    );
    const guestUpdated = await guest.client.nextMessage("config-updated");
    const formerHostUpdated = await hostClient.nextMessage("config-updated");
    expect(guestUpdated.config.mode2).toBe("60");
    expect(formerHostUpdated.config.mode2).toBe("60");
  });
});
