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
import type { Configuration as ServerConfigType } from "@monkeytype/schemas/configuration";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import * as RoomDal from "../../../src/dal/room";
import * as UserDal from "../../../src/dal/user";
import * as Configuration from "../../../src/init/configuration";
import * as DB from "../../../src/init/db";
import { getConnection } from "../../../src/init/redis";
import * as AuthUtil from "../../../src/utils/auth";
import {
  clearAllScheduledRoomTimers,
  registerRoundCutoffHandler,
} from "../../../src/ws/room-scheduler";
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
    timeoutMs = 4000,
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
      timeoutMs = 4000,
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

describe("Room Countdown & Live Race Lifecycle", () => {
  let httpServer: http.Server;
  let wss: ReturnType<typeof initWebSocketServer>;
  let port: number;
  const openSockets: BufferedSocket[] = [];
  const createdUids: string[] = [];
  const createdRooms: { roomId: string; code: string }[] = [];

  const createTrackedRoom = async (
    uid: string,
    config: RoomConfig = baseConfig,
  ): Promise<{ roomId: string; code: string }> => {
    const created = await RoomDal.createRoom({
      uid,
      config,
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

  const setRoomsConfig = async (
    overrides: Partial<ServerConfigType["rooms"]>,
  ): Promise<void> => {
    const baseCfg = await Configuration.getCachedConfiguration();
    const cfg = structuredClone(baseCfg);
    cfg.rooms = {
      ...cfg.rooms,
      enabled: true,
      maxPlayersPerRoom: 8,
      emptyRoomTtlSeconds: 120,
      activeRoomTtlSeconds: 900,
      countdownMs: 350,
      submitGraceMs: 250,
      maxWordsRoundSeconds: 60,
      validModeRules: [],
      ...overrides,
    };
    vi.spyOn(Configuration, "getCachedConfiguration").mockResolvedValue(cfg);
  };

  beforeAll(async () => {
    await redisSetup();
    await setRoomsConfig({});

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
    clearAllScheduledRoomTimers();
    registerRoundCutoffHandler(null);
    await setRoomsConfig({});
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
          RoomDal.roomSubmissionsKey(r.roomId),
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
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("rejects start-race if < 2 players, not host, or any player is not ready", async () => {
    const creatorUid = await createTrackedUser("creator");
    const room = await createTrackedRoom(creatorUid);

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: creatorUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    // 1 player ready -> rejected
    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await host.nextMessage("participant-ready");

    host.ws.send(JSON.stringify({ type: "start-race" }));
    const errTooFew = await host.nextMessage("error");
    expect(errTooFew.code).toBe("NOT_ENOUGH_PLAYERS");

    // Second player joins (not ready)
    const p2 = await createAndJoin(
      port,
      "player2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    // Host starts while player2 not ready -> rejected
    host.ws.send(JSON.stringify({ type: "start-race" }));
    const errNotReady = await host.nextMessage("error");
    expect(errNotReady.code).toBe("PLAYERS_NOT_READY");

    // Player2 readies up, then non-host attempts start-race -> rejected
    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await p2.client.nextMessage("participant-ready");
    await host.nextMessage("participant-ready");

    p2.client.ws.send(JSON.stringify({ type: "start-race" }));
    const errNotHost = await p2.client.nextMessage("error");
    expect(errNotHost.code).toBe("NOT_HOST");
  });

  it("transitions idle -> countdown -> competing with roundSeed, quoteId, and cutoff hook", async () => {
    await setRoomsConfig({ countdownMs: 300, submitGraceMs: 150 });
    const quoteConfig: RoomConfig = {
      mode: "quote",
      mode2: "42",
      language: "english",
      punctuation: true,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    const cutoffFired = new Promise<{ roomId: string; roundId: string }>(
      (resolve) => {
        registerRoundCutoffHandler((rId, rndId) => {
          resolve({ roomId: rId, roundId: rndId });
        });
      },
    );

    const creatorUid = await createTrackedUser("host-quote");
    const room = await createTrackedRoom(creatorUid, quoteConfig);

    const p1 = await openClient(port);
    openSockets.push(p1);
    p1.ws.send(JSON.stringify({ type: "auth", token: creatorUid }));
    await p1.nextMessage("hello");
    p1.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await p1.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "racer-2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await p1.nextMessage("participant-joined");

    p1.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await p1.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await p1.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    p1.ws.send(JSON.stringify({ type: "start-race" }));

    const [cd1, cd2] = await Promise.all([
      p1.nextMessage("race-countdown"),
      p2.client.nextMessage("race-countdown"),
    ]);

    expect(cd1.roundId).toBe(cd2.roundId);
    expect(cd1.seed).toBeTruthy();
    expect(cd1.seed).toBe(cd2.seed);
    expect(cd1.quoteId).toBe("42");
    expect(cd2.quoteId).toBe("42");
    expect(cd1.durationMs).toBe(60_000);
    expect(cd1.startsInMs).toBeGreaterThanOrEqual(0);
    expect(cd1.startsInMs).toBeLessThanOrEqual(350);

    const countdownMeta = await RoomDal.getRoomMetaById(room.roomId);
    expect(countdownMeta?.state).toBe("countdown");
    expect(countdownMeta?.starterCount).toBe(2);

    const [rs1, rs2] = await Promise.all([
      p1.nextMessage("race-started", 2000),
      p2.client.nextMessage("race-started", 2000),
    ]);
    expect(rs1.roundId).toBe(cd1.roundId);
    expect(rs2.roundId).toBe(cd1.roundId);

    const competingMeta = await RoomDal.getRoomMetaById(room.roomId);
    expect(competingMeta?.state).toBe("competing");

    // Verify cutoff handler wasn't called yet since maxWordsRoundSeconds is 60s
    const race = await Promise.race([
      cutoffFired.then(() => "fired"),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("pending"), 100),
      ),
    ]);
    expect(race).toBe("pending");
  });

  it("aborts countdown back to idle if a player drops leaving fewer than 2 players", async () => {
    await setRoomsConfig({ countdownMs: 500 });

    const creatorUid = await createTrackedUser("abort-host");
    const room = await createTrackedRoom(creatorUid);

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: creatorUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "abort-leaver",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await host.nextMessage("participant-ready");
    await host.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    host.ws.send(JSON.stringify({ type: "start-race" }));
    await host.nextMessage("race-countdown");
    await p2.client.nextMessage("race-countdown");

    // Player 2 disconnects during countdown leaving 1 player
    await p2.client.close();

    const leftMsg = await host.nextMessage("participant-left");
    expect(leftMsg.uid).toBe(p2.uid);
    const abortedMsg = await host.nextMessage("countdown-aborted");
    expect(abortedMsg.reason).toMatch(/players/i);

    const snapshot = await RoomDal.getRoomSnapshot(room.roomId);
    expect(snapshot?.state).toBe("idle");
    expect(snapshot?.participants).toHaveLength(1);
    expect(snapshot?.participants[0]?.ready).toBe(false);
    expect(snapshot?.participants[0]?.status).toBe("joined");

    // Wait past original countdownMs to confirm scheduler does NOT flip to competing
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterMeta = await RoomDal.getRoomMetaById(room.roomId);
    expect(afterMeta?.state).toBe("idle");
  });

  it("handles host disconnect during competing without mid-race host transfer and marks host DNF", async () => {
    await setRoomsConfig({ countdownMs: 150, submitGraceMs: 200 });

    const hostUid = await createTrackedUser("midrace-host");
    const room = await createTrackedRoom(hostUid, {
      ...baseConfig,
      mode2: "15",
    });

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "midrace-player2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await host.nextMessage("participant-ready");
    await host.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    host.ws.send(JSON.stringify({ type: "start-race" }));
    await Promise.all([
      host.nextMessage("race-countdown"),
      p2.client.nextMessage("race-countdown"),
    ]);
    await Promise.all([
      host.nextMessage("race-started", 2000),
      p2.client.nextMessage("race-started", 2000),
    ]);

    // Host drops unexpectedly mid-race
    await host.close();

    const leftEvent = await p2.client.nextMessage("participant-left", 2000);
    expect(leftEvent.uid).toBe(hostUid);
    expect(leftEvent.reason).toBe("disconnected");
    expect(leftEvent.newHostUid).toBeUndefined();

    const finishedEvent = await p2.client.nextMessage("player-finished", 2000);
    expect(finishedEvent.uid).toBe(hostUid);
    expect(finishedEvent.status).toBe("dnf");

    // Ensure host-changed is NOT emitted mid-race
    await expect(p2.client.nextMessage("host-changed", 200)).rejects.toThrow();

    // Confirm Redis state stayed competing, hostUid remained unchanged, and DNF stored in :submissions
    const meta = await RoomDal.getRoomMetaById(room.roomId);
    expect(meta?.state).toBe("competing");
    expect(meta?.hostUid).toBe(hostUid);

    const conn = getConnection();
    const rawSub = await conn?.hget(
      RoomDal.roomSubmissionsKey(room.roomId),
      hostUid,
    );
    expect(rawSub).toBeTruthy();
    expect(JSON.parse(rawSub ?? "{}")).toMatchObject({
      uid: hostUid,
      status: "dnf",
      rank: null,
    });
  });

  it("invokes registered round cutoff handler when endTime elapses", async () => {
    await setRoomsConfig({ countdownMs: 120, submitGraceMs: 100 });

    const cutoffPromise = new Promise<{ roomId: string; roundId: string }>(
      (resolve) => {
        registerRoundCutoffHandler((roomId, roundId) => {
          resolve({ roomId, roundId });
        });
      },
    );

    const hostUid = await createTrackedUser("cutoff-host");
    // Use 1-second custom time limit so cutoff fires in ~220ms + 1000ms
    const room = await createTrackedRoom(hostUid, {
      mode: "custom",
      mode2: "custom",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
      customText: {
        text: ["hello", "world"],
        mode: "repeat",
        limit: { mode: "time", value: 1 },
        pipeDelimiter: false,
      },
    });

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "cutoff-p2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await host.nextMessage("participant-ready");
    await host.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    host.ws.send(JSON.stringify({ type: "start-race" }));
    const cd = await host.nextMessage("race-countdown");
    await host.nextMessage("race-started", 2000);

    const cutoffResult = await Promise.race([
      cutoffPromise,
      new Promise<never>((_res, rej) =>
        setTimeout(() => rej(new Error("Cutoff timer did not fire")), 3000),
      ),
    ]);
    expect(cutoffResult).toEqual({ roomId: room.roomId, roundId: cd.roundId });
  });

  it("keeps countdown active and decrements starterCount when 1 of 3 players disconnects during countdown", async () => {
    await setRoomsConfig({ countdownMs: 350, submitGraceMs: 150 });

    const hostUid = await createTrackedUser("three-host");
    const room = await createTrackedRoom(hostUid);

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "three-p2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    const p3 = await createAndJoin(
      port,
      "three-p3",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");
    await p2.client.nextMessage("participant-joined");

    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    p3.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));

    for (let i = 0; i < 3; i++) {
      await host.nextMessage("participant-ready");
      await p2.client.nextMessage("participant-ready");
      await p3.client.nextMessage("participant-ready");
    }

    host.ws.send(JSON.stringify({ type: "start-race" }));
    await Promise.all([
      host.nextMessage("race-countdown"),
      p2.client.nextMessage("race-countdown"),
      p3.client.nextMessage("race-countdown"),
    ]);

    // Player 3 disconnects during countdown -> 2 players remain
    await p3.client.close();

    const [left1, left2] = await Promise.all([
      host.nextMessage("participant-left"),
      p2.client.nextMessage("participant-left"),
    ]);
    expect(left1.uid).toBe(p3.uid);
    expect(left2.uid).toBe(p3.uid);

    const metaAfterDrop = await RoomDal.getRoomMetaById(room.roomId);
    expect(metaAfterDrop?.state).toBe("countdown");
    expect(metaAfterDrop?.starterCount).toBe(2);

    const [rs1, rs2] = await Promise.all([
      host.nextMessage("race-started", 2000),
      p2.client.nextMessage("race-started", 2000),
    ]);
    expect(rs1.roundId).toBeTruthy();
    expect(rs1.roundId).toBe(rs2.roundId);
  });

  it("serializes pipelined per-socket messages and locks config atomically in countdown", async () => {
    await setRoomsConfig({ countdownMs: 300, submitGraceMs: 150 });

    const hostUid = await createTrackedUser("pipe-host");
    const room = await createTrackedRoom(hostUid);

    const host = await openClient(port);
    openSockets.push(host);
    host.ws.send(JSON.stringify({ type: "auth", token: hostUid }));
    await host.nextMessage("hello");
    host.ws.send(JSON.stringify({ type: "join-room", roomId: room.roomId }));
    await host.nextMessage("room-snapshot");

    const p2 = await createAndJoin(
      port,
      "pipe-p2",
      room.roomId,
      openSockets,
      createdUids,
    );
    await host.nextMessage("participant-joined");

    p2.client.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    await host.nextMessage("participant-ready");
    await p2.client.nextMessage("participant-ready");

    // Pipeline host set-ready and start-race in back-to-back WS frames
    host.ws.send(JSON.stringify({ type: "set-ready", ready: true }));
    host.ws.send(JSON.stringify({ type: "start-race" }));

    const readyMsg = await host.nextMessage("participant-ready");
    expect(readyMsg.ready).toBe(true);

    const countdownMsg = await host.nextMessage("race-countdown");
    expect(countdownMsg.config).toEqual(baseConfig);
  });
});
