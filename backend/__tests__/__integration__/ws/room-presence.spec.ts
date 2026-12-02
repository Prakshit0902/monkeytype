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
import { WebSocket } from "ws";
import type { DecodedIdToken } from "firebase-admin/auth";
import { ServerRoomWsMessage } from "@monkeytype/contracts/room-ws";
import * as RoomDal from "../../../src/dal/room";
import * as UserDal from "../../../src/dal/user";
import * as Configuration from "../../../src/init/configuration";
import * as DB from "../../../src/init/db";
import { getConnection } from "../../../src/init/redis";
import * as AuthUtil from "../../../src/utils/auth";
import * as PubSub from "../../../src/ws/pubsub";
import {
  closeWebSocketServer,
  initWebSocketServer,
} from "../../../src/ws/server";
import { cleanupKeys, redisSetup } from "../redis";

const baseConfig = {
  mode: "time" as const,
  mode2: "60",
  language: "english" as const,
  punctuation: false,
  numbers: false,
  difficulty: "normal" as const,
  stopOnError: "off" as const,
  maxPlayers: 4,
};

type BufferedSocket = {
  ws: WebSocket;
  nextMessage: <T extends ServerRoomWsMessage["type"]>(
    type?: T,
    timeoutMs?: number,
  ) => Promise<Extract<ServerRoomWsMessage, { type: T }>>;
  waitForClose: (
    timeoutMs?: number,
  ) => Promise<{ code: number; reason: string }>;
  close: () => Promise<void>;
};

async function openClient(port: number): Promise<BufferedSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue: ServerRoomWsMessage[] = [];
  const waiters: ((msg: ServerRoomWsMessage) => void)[] = [];
  let closedInfo: { code: number; reason: string } | null = null;
  const closeWaiters: ((info: { code: number; reason: string }) => void)[] = [];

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

  ws.on("close", (code, reason) => {
    closedInfo = { code, reason: reason.toString() };
    while (closeWaiters.length > 0) {
      const resolve = closeWaiters.shift();
      resolve?.(closedInfo);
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
    waitForClose: async (timeoutMs = 3000) => {
      if (closedInfo !== null) {
        return closedInfo;
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for WS close"));
        }, timeoutMs);
        closeWaiters.push((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    },
    close: async () => {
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

async function createAndAuthUser(
  name: string,
): Promise<{ uid: string; name: string }> {
  const uid = new ObjectId().toHexString();
  await UserDal.addUser(name, `${uid}@example.com`, uid);
  return { uid, name };
}

describe("Room WebSocket Presence", () => {
  let httpServer: http.Server;
  let wss: ReturnType<typeof initWebSocketServer>;
  let port: number;
  let configGate: Promise<void> | null = null;
  const openSockets: BufferedSocket[] = [];

  beforeAll(async () => {
    await redisSetup();

    const cfg = structuredClone(await Configuration.getCachedConfiguration());
    cfg.rooms = {
      ...cfg.rooms,
      enabled: true,
      maxPlayersPerRoom: 10,
      emptyRoomTtlSeconds: 120,
      activeRoomTtlSeconds: 900,
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 10000,
    };
    vi.spyOn(Configuration, "getCachedConfiguration").mockImplementation(
      async () => {
        if (configGate !== null) {
          await configGate;
        }
        return cfg;
      },
    );

    vi.spyOn(AuthUtil, "verifyIdToken").mockImplementation(async (token) => {
      if (token.startsWith("invalid")) {
        throw new Error("Invalid token");
      }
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
    await cleanupKeys("room:");
    await cleanupKeys("roomcode:");
    await cleanupKeys("user:");
    await DB.collection("users").deleteMany({});
  });

  afterAll(async () => {
    await closeWebSocketServer(wss);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    vi.restoreAllMocks();
  });

  it("authenticates two sockets, joins room, and broadcasts participant-joined via Pub/Sub", async () => {
    const p1 = await createAndAuthUser("RacerOne");
    const p2 = await createAndAuthUser("RacerTwo");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    const hello1 = await c1.nextMessage("hello");
    expect(hello1.uid).toBe(p1.uid);

    c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    const snap1 = await c1.nextMessage("room-snapshot");
    expect(snap1.snapshot.participants).toHaveLength(1);
    expect(snap1.snapshot.hostUid).toBe(p1.uid);

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await c2.nextMessage("hello");
    c2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

    const snap2 = await c2.nextMessage("room-snapshot");
    expect(snap2.snapshot.participants.map((p) => p.uid)).toEqual([
      p1.uid,
      p2.uid,
    ]);

    const joinedP1 = await c1.nextMessage("participant-joined");
    expect(joinedP1.participant.uid).toBe(p1.uid);

    const joinedBroadcast = await c1.nextMessage("participant-joined");
    expect(joinedBroadcast.participant.uid).toBe(p2.uid);
    expect(joinedBroadcast.participant.name).toBe("RacerTwo");
  });

  it("evicts dead sockets when heartbeat timeout elapses", async () => {
    const hbServer = http.createServer();
    const hbWss = initWebSocketServer(hbServer, {
      authTimeoutMs: 500,
      heartbeatIntervalMs: 40,
      heartbeatTimeoutMs: 100,
    });

    await new Promise<void>((resolve) => {
      hbServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = hbServer.address();
    const hbPort = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const p1 = await createAndAuthUser("GhostPlayer");
      const created = await RoomDal.createRoom({
        uid: p1.uid,
        config: baseConfig,
        emptyRoomTtlSeconds: 120,
      });

      const ghostWs = new WebSocket(`ws://127.0.0.1:${hbPort}/ws`, {
        autoPong: false,
      });
      const queuedMessages: ServerRoomWsMessage[] = [];
      const messageWaiters: ((msg: ServerRoomWsMessage) => void)[] = [];
      ghostWs.on("message", (raw) => {
        const text =
          typeof raw === "string"
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : raw instanceof ArrayBuffer
                ? Buffer.from(raw).toString("utf8")
                : raw.toString("utf8");
        const msg = JSON.parse(text) as ServerRoomWsMessage;
        const waiter = messageWaiters.shift();
        if (waiter !== undefined) {
          waiter(msg);
        } else {
          queuedMessages.push(msg);
        }
      });
      const nextGhostMsg = async <T extends ServerRoomWsMessage["type"]>(
        type: T,
      ): Promise<Extract<ServerRoomWsMessage, { type: T }>> => {
        while (true) {
          const next =
            queuedMessages.shift() ??
            (await new Promise<ServerRoomWsMessage>((resolve) => {
              messageWaiters.push(resolve);
            }));
          if (next.type === type) {
            return next as Extract<ServerRoomWsMessage, { type: T }>;
          }
        }
      };

      await new Promise<void>((resolve, reject) => {
        ghostWs.once("open", () => resolve());
        ghostWs.once("error", reject);
      });

      const closedPromise = new Promise<void>((resolve) => {
        ghostWs.once("close", () => resolve());
      });

      ghostWs.send(JSON.stringify({ type: "auth", token: p1.uid }));
      await nextGhostMsg("hello");
      ghostWs.send(
        JSON.stringify({ type: "join-room", roomId: created.roomId }),
      );
      await nextGhostMsg("room-snapshot");

      await closedPromise;
      await vi.waitFor(async () => {
        const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
        expect(snapshot?.participants).toHaveLength(0);
      });
    } finally {
      await closeWebSocketServer(hbWss);
      await new Promise<void>((resolve) => {
        hbServer.close(() => resolve());
      });
    }
  });

  it("rejects unauthenticated messages and banned users with close 4003", async () => {
    const bannedUser = await createAndAuthUser("BannedUser");
    await DB.collection("users").updateOne(
      { uid: bannedUser.uid },
      { $set: { banned: true } },
    );

    const unauth = await openClient(port);
    openSockets.push(unauth);
    unauth.ws.send(JSON.stringify({ type: "join-room", roomId: "some-room" }));
    const err1 = await unauth.nextMessage("error");
    expect(err1.code).toBe("UNAUTHORIZED");
    expect((await unauth.waitForClose()).code).toBe(4003);

    const bannedSock = await openClient(port);
    openSockets.push(bannedSock);
    bannedSock.ws.send(JSON.stringify({ type: "auth", token: bannedUser.uid }));
    const err2 = await bannedSock.nextMessage("error");
    expect(err2.code).toBe("FORBIDDEN");
    expect((await bannedSock.waitForClose()).code).toBe(4003);
  });

  it("rejects join when room state is not idle", async () => {
    const p1 = await createAndAuthUser("HostUser");
    const p2 = await createAndAuthUser("LateJoiner");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const conn = getConnection();
    if (conn === null) throw new Error("Redis not connected");
    await conn.hset(RoomDal.roomMetaKey(created.roomId), "state", "competing");

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await c2.nextMessage("hello");
    c2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

    const err = await c2.nextMessage("error");
    expect(err.code).toBe("ROOM_ALREADY_STARTED");
  });

  it("replaces F5 socket with 4001 without evicting participant when old socket closes", async () => {
    const p1 = await createAndAuthUser("RefreshPlayer");
    const p2 = await createAndAuthUser("Observer");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const tab1 = await openClient(port);
    openSockets.push(tab1);
    tab1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await tab1.nextMessage("hello");
    tab1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await tab1.nextMessage("room-snapshot");

    const observer = await openClient(port);
    openSockets.push(observer);
    observer.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await observer.nextMessage("hello");
    observer.ws.send(
      JSON.stringify({ type: "join-room", roomId: created.roomId }),
    );
    await observer.nextMessage("room-snapshot");

    const tab2 = await openClient(port);
    openSockets.push(tab2);
    tab2.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await tab2.nextMessage("hello");
    tab2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

    const closedOld = await tab1.waitForClose();
    expect(closedOld.code).toBe(4001);

    const snap2 = await tab2.nextMessage("room-snapshot");
    expect(snap2.snapshot.participants.map((p) => p.uid)).toEqual([
      p1.uid,
      p2.uid,
    ]);

    // Ensure old socket close did not remove p1 from Redis
    const afterRefresh = await RoomDal.getRoomSnapshot(created.roomId);
    expect(afterRefresh?.participants.map((p) => p.uid)).toEqual([
      p1.uid,
      p2.uid,
    ]);
  });

  it("rejects joining a second room while active in another room", async () => {
    const p1 = await createAndAuthUser("OwnerA");
    const p2 = await createAndAuthUser("OwnerB");
    const roomA = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });
    const roomB = await RoomDal.createRoom({
      uid: p2.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");
    c1.ws.send(JSON.stringify({ type: "join-room", roomId: roomA.roomId }));
    await c1.nextMessage("room-snapshot");

    c1.ws.send(JSON.stringify({ type: "join-room", roomId: roomB.roomId }));
    const err = await c1.nextMessage("error");
    expect(err.code).toBe("ALREADY_IN_ANOTHER_ROOM");
  });

  it("transfers hostUid atomically to earliest joined player on idle leave", async () => {
    const p1 = await createAndAuthUser("HostFirst");
    const p2 = await createAndAuthUser("NextHost");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");
    c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c1.nextMessage("room-snapshot");

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await c2.nextMessage("hello");
    c2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c2.nextMessage("room-snapshot");

    c1.ws.send(JSON.stringify({ type: "leave-room" }));

    const leftMsg = await c2.nextMessage("participant-left");
    expect(leftMsg.uid).toBe(p1.uid);
    expect(leftMsg.newHostUid).toBe(p2.uid);

    const hostMsg = await c2.nextMessage("host-changed");
    expect(hostMsg.hostUid).toBe(p2.uid);

    const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
    expect(snapshot?.hostUid).toBe(p2.uid);
    expect(snapshot?.creatorUid).toBe(p1.uid);
  });

  it("attaches error listeners on ws/wss and bounds maxPayload to reject oversized frames", async () => {
    const p1 = await createAndAuthUser("ErrorGuardUser");
    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");

    expect(wss.listenerCount("error")).toBeGreaterThan(0);

    const [serverWs] = [...wss.clients];
    expect(serverWs).toBeDefined();
    if (serverWs === undefined) {
      throw new Error("Expected connected server WebSocket");
    }
    expect(serverWs.listenerCount("error")).toBeGreaterThan(0);
    expect(() =>
      serverWs.emit("error", new Error("Simulated ECONNRESET")),
    ).not.toThrow();

    expect(wss.options.maxPayload).toBeGreaterThan(0);
    expect(wss.options.maxPayload).toBeLessThanOrEqual(128 * 1024);

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(
      JSON.stringify({
        type: "auth",
        token: `invalid_${"x".repeat(256 * 1024)}`,
      }),
    );
    const closed = await c2.waitForClose();
    expect(closed.code).toBe(1009);
  });

  it("cleans up participant if socket closes while RoomDal.joinRoom is in-flight", async () => {
    const p1 = await createAndAuthUser("MidJoinCloser");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    let markJoinInFlight!: () => void;
    const joinInFlight = new Promise<void>((resolve) => {
      markJoinInFlight = resolve;
    });
    let releaseJoin!: () => void;
    const releaseJoinPromise = new Promise<void>((resolve) => {
      releaseJoin = resolve;
    });

    const joinSpy = vi
      .spyOn(RoomDal, "joinRoom")
      .mockImplementationOnce(async (opts) => {
        joinSpy.mockRestore();
        const res = await RoomDal.joinRoom(opts);
        markJoinInFlight();
        await releaseJoinPromise;
        return res;
      });

    try {
      const c1 = await openClient(port);
      openSockets.push(c1);
      c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
      await c1.nextMessage("hello");

      c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
      await joinInFlight;

      await c1.close();
      await vi.waitFor(() => {
        expect(wss.clients.size).toBe(0);
      });

      releaseJoin();
      await new Promise((r) => setTimeout(r, 50));

      const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
      expect(snapshot?.participants).toHaveLength(0);

      const conn = getConnection();
      if (conn === null) throw new Error("Redis not connected");
      expect(await conn.get(RoomDal.userActiveRoomKey(p1.uid))).toBeNull();
    } finally {
      releaseJoin();
      joinSpy.mockRestore();
    }
  });

  it("ignores concurrent duplicate join-room messages without leaking Pub/Sub subscriptions", async () => {
    const p1 = await createAndAuthUser("DoubleJoiner");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    let markJoinInFlight!: () => void;
    const joinInFlight = new Promise<void>((resolve) => {
      markJoinInFlight = resolve;
    });
    let releaseJoin!: () => void;
    const releaseJoinPromise = new Promise<void>((resolve) => {
      releaseJoin = resolve;
    });

    const subscribeSpy = vi.spyOn(PubSub, "subscribeRoom");
    const joinSpy = vi
      .spyOn(RoomDal, "joinRoom")
      .mockImplementationOnce(async (opts) => {
        joinSpy.mockRestore();
        const res = await RoomDal.joinRoom(opts);
        markJoinInFlight();
        await releaseJoinPromise;
        return res;
      });

    try {
      const c1 = await openClient(port);
      openSockets.push(c1);
      c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
      await c1.nextMessage("hello");

      c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
      await joinInFlight;

      // Second join-room arrives while first joinRoom await is still pending
      c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
      await new Promise((r) => setTimeout(r, 20));
      releaseJoin();

      await c1.nextMessage("room-snapshot");
      await new Promise((r) => setTimeout(r, 50));

      expect(subscribeSpy).toHaveBeenCalledTimes(1);
    } finally {
      releaseJoin();
      joinSpy.mockRestore();
      subscribeSpy.mockRestore();
    }
  });

  it("scopes socket registry per WebSocketServer instance so another server heartbeat does not evict main sockets", async () => {
    const p1 = await createAndAuthUser("IsolatedSocket");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");
    c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c1.nextMessage("room-snapshot");

    const hbServer = http.createServer();
    const hbWss = initWebSocketServer(hbServer, {
      authTimeoutMs: 500,
      heartbeatIntervalMs: 30,
      heartbeatTimeoutMs: 60,
    });
    await new Promise<void>((resolve) => {
      hbServer.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      await new Promise((r) => setTimeout(r, 150));
      await closeWebSocketServer(hbWss);

      expect(c1.ws.readyState).toBe(WebSocket.OPEN);
      c1.ws.send(JSON.stringify({ type: "ping", clientTime: 12345 }));
      const pong = await c1.nextMessage("pong");
      expect(pong.clientTime).toBe(12345);

      const snapshot = await RoomDal.getRoomSnapshot(created.roomId);
      expect(snapshot?.participants.map((p) => p.uid)).toEqual([p1.uid]);
    } finally {
      await closeWebSocketServer(hbWss);
      await new Promise<void>((resolve) => {
        hbServer.close(() => resolve());
      });
    }
  });

  it("does not leak heartbeat interval when closed before getCachedConfiguration resolves", async () => {
    let releaseConfig!: () => void;
    configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });

    const realSetInterval = globalThis.setInterval;
    const createdTimers: ReturnType<typeof setInterval>[] = [];
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((fn, ms, ...args) => {
        const handle = realSetInterval(fn, ms, ...args);
        createdTimers.push(handle);
        return handle;
      });

    const fastServer = http.createServer();
    const fastWss = initWebSocketServer(fastServer);

    try {
      await closeWebSocketServer(fastWss);
      releaseConfig();
      configGate = null;
      await new Promise((r) => setTimeout(r, 20));

      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      configGate = null;
      releaseConfig();
      for (const timer of createdTimers) {
        clearInterval(timer);
      }
      setIntervalSpy.mockRestore();
      fastServer.close();
    }
  });

  it("awaits in-flight disconnect leaveRoom handlers before closeWebSocketServer resolves", async () => {
    const p1 = await createAndAuthUser("ShutdownPlayer");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const shutdownServer = http.createServer();
    const shutdownWss = initWebSocketServer(shutdownServer, {
      authTimeoutMs: 500,
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 10000,
    });
    await new Promise<void>((resolve) => {
      shutdownServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = shutdownServer.address();
    const shutdownPort =
      typeof addr === "object" && addr !== null ? addr.port : 0;

    let leaveFinished = false;
    const leaveSpy = vi
      .spyOn(RoomDal, "leaveRoom")
      .mockImplementationOnce(async (opts) => {
        leaveSpy.mockRestore();
        await new Promise((r) => setTimeout(r, 50));
        const res = await RoomDal.leaveRoom(opts);
        leaveFinished = true;
        return res;
      });

    try {
      const c1 = await openClient(shutdownPort);
      openSockets.push(c1);
      c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
      await c1.nextMessage("hello");
      c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
      await c1.nextMessage("room-snapshot");

      await closeWebSocketServer(shutdownWss);
      expect(leaveFinished).toBe(true);
    } finally {
      leaveSpy.mockRestore();
      await closeWebSocketServer(shutdownWss);
      await new Promise<void>((resolve) => {
        shutdownServer.close(() => resolve());
      });
    }
  });

  it("closes idle unauthenticated sockets with 4003 after authTimeoutMs", async () => {
    const c1 = await openClient(port);
    openSockets.push(c1);

    const err = await c1.nextMessage("error");
    expect(err.code).toBe("UNAUTHORIZED");
    const closed = await c1.waitForClose();
    expect(closed.code).toBe(4003);
  });

  it("rejects join with ROOM_FULL when maxPlayers capacity is reached", async () => {
    const p1 = await createAndAuthUser("CapPlayer1");
    const p2 = await createAndAuthUser("CapPlayer2");
    const p3 = await createAndAuthUser("CapPlayer3");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: { ...baseConfig, maxPlayers: 2 },
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");
    c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c1.nextMessage("room-snapshot");

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await c2.nextMessage("hello");
    c2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c2.nextMessage("room-snapshot");

    const c3 = await openClient(port);
    openSockets.push(c3);
    c3.ws.send(JSON.stringify({ type: "auth", token: p3.uid }));
    await c3.nextMessage("hello");
    c3.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

    const err = await c3.nextMessage("error");
    expect(err.code).toBe("ROOM_FULL");
  });

  it("replies with pong containing clientTime and serverTime on ping", async () => {
    const p1 = await createAndAuthUser("PingUser");
    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");

    const clientTime = 1700000123456;
    c1.ws.send(JSON.stringify({ type: "ping", clientTime }));
    const pong = await c1.nextMessage("pong");
    expect(pong.clientTime).toBe(clientTime);
    expect(typeof pong.serverTime).toBe("number");
    expect(pong.serverTime).toBeGreaterThan(0);
  });

  it("clears hostUid and resets TTL to emptyRoomTtlSeconds when last player leaves, then promotes next joiner", async () => {
    const p1 = await createAndAuthUser("FirstOwner");
    const p2 = await createAndAuthUser("SecondJoiner");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    const c1 = await openClient(port);
    openSockets.push(c1);
    c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
    await c1.nextMessage("hello");
    c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));
    await c1.nextMessage("room-snapshot");

    const conn = getConnection();
    if (conn === null) throw new Error("Redis not connected");

    const ttlWhileActive = await conn.ttl(RoomDal.roomMetaKey(created.roomId));
    expect(ttlWhileActive).toBeGreaterThan(120);

    c1.ws.send(JSON.stringify({ type: "leave-room" }));
    await vi.waitFor(async () => {
      const snap = await RoomDal.getRoomSnapshot(created.roomId);
      expect(snap?.participants).toHaveLength(0);
      expect(snap?.hostUid).toBeNull();
    });

    const ttlAfterEmpty = await conn.ttl(RoomDal.roomMetaKey(created.roomId));
    expect(ttlAfterEmpty).toBeGreaterThan(0);
    expect(ttlAfterEmpty).toBeLessThanOrEqual(120);

    const c2 = await openClient(port);
    openSockets.push(c2);
    c2.ws.send(JSON.stringify({ type: "auth", token: p2.uid }));
    await c2.nextMessage("hello");
    c2.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

    const snap2 = await c2.nextMessage("room-snapshot");
    expect(snap2.snapshot.hostUid).toBe(p2.uid);
    expect(snap2.snapshot.participants.map((p) => p.uid)).toEqual([p2.uid]);
  });

  it("queues pre-hello join-room sent immediately after auth and rejects duplicate concurrent auth", async () => {
    const p1 = await createAndAuthUser("FastClient");
    const created = await RoomDal.createRoom({
      uid: p1.uid,
      config: baseConfig,
      emptyRoomTtlSeconds: 120,
    });

    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const origSpy = vi
      .spyOn(AuthUtil, "verifyIdToken")
      .mockImplementationOnce(async (token) => {
        await verifyGate;
        return {
          uid: token,
          aud: "test",
          auth_time: 100,
          exp: 9999999999,
          iat: 100,
          iss: "test",
          sub: token,
          firebase: { identities: {}, sign_in_provider: "custom" },
        } satisfies DecodedIdToken;
      });

    try {
      const c1 = await openClient(port);
      openSockets.push(c1);
      c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
      // Send duplicate auth and pipelined join-room before hello arrives
      c1.ws.send(JSON.stringify({ type: "auth", token: p1.uid }));
      c1.ws.send(JSON.stringify({ type: "join-room", roomId: created.roomId }));

      const dupErr = await c1.nextMessage("error");
      expect(dupErr.code).toBe("INVALID_STATE");

      releaseVerify();
      const hello = await c1.nextMessage("hello");
      expect(hello.uid).toBe(p1.uid);
      const snap = await c1.nextMessage("room-snapshot");
      expect(snap.snapshot.roomId).toBe(created.roomId);
      expect(snap.snapshot.participants.map((p) => p.uid)).toEqual([p1.uid]);
    } finally {
      releaseVerify();
      origSpy.mockRestore();
    }
  });
});
