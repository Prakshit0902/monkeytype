import type { IncomingMessage, Server as HttpServer } from "http";
import type { Duplex } from "stream";
import { v4 as uuidv4 } from "uuid";
import { WebSocket, WebSocketServer } from "ws";
import {
  ClientRoomWsMessage,
  ClientRoomWsMessageSchema,
  ServerRoomWsMessage,
} from "@monkeytype/contracts/room-ws";
import * as UserDal from "../dal/user";
import { getCachedConfiguration } from "../init/configuration";
import { verifyIdToken } from "../utils/auth";
import Logger from "../utils/logger";
import {
  handleDisconnect,
  handleJoinRoom,
  handleLeaveRoom,
  handleSetReady,
  handleStartRace,
  handleUpdateConfig,
} from "./handlers/lobby";
import { closePubSub } from "./pubsub";
import { clearAllScheduledRoomTimers } from "./room-scheduler";

export type RoomSocketContext = {
  connectionId: string;
  ws: WebSocket;
  uid: string | null;
  name: string | null;
  roomId: string | null;
  unsubscribeRoom: (() => Promise<void>) | null;
  lastSeenAt: number;
  closed: boolean;
  isJoining: boolean;
  send: (msg: ServerRoomWsMessage) => void;
  close: (code: number, reason: string) => void;
};

export type WebSocketServerOptions = {
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
};

const DEFAULT_AUTH_TIMEOUT_MS = 5000;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_PRE_AUTH_QUEUE = 10;

type SocketRegistryEntry = {
  ctx: RoomSocketContext;
  evict: (code: number, reason: string) => void;
};

const activeRegistries = new Set<Map<string, SocketRegistryEntry>>();
const serverCloseHandlers = new WeakMap<WebSocketServer, () => Promise<void>>();

export function evictSocketByConnectionId(
  connectionId: string,
  code: number,
  reason: string,
): void {
  for (const registry of activeRegistries) {
    const entry = registry.get(connectionId);
    if (entry !== undefined) {
      entry.evict(code, reason);
      return;
    }
  }
}

function sendWsMessage(ws: WebSocket, msg: ServerRoomWsMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function authenticateSocket(
  ctx: RoomSocketContext,
  token: string,
): Promise<boolean> {
  try {
    const decoded = await verifyIdToken(token);
    if (ctx.closed) {
      return false;
    }

    const user = await UserDal.getPartialUser(decoded.uid, "ws auth", [
      "uid",
      "name",
      "banned",
    ]);
    if (ctx.closed) {
      return false;
    }

    if (user.banned === true) {
      ctx.send({
        type: "error",
        code: "FORBIDDEN",
        message: "Banned users cannot join rooms",
      });
      ctx.close(4003, "Banned");
      return false;
    }

    ctx.uid = user.uid;
    ctx.name = user.name;
    ctx.send({
      type: "hello",
      uid: user.uid,
      serverTime: Date.now(),
    });
    return true;
  } catch (err) {
    Logger.warning(`WS auth failed for ${ctx.connectionId}: ${String(err)}`);
    if (!ctx.closed) {
      ctx.send({
        type: "error",
        code: "UNAUTHORIZED",
        message: "Invalid or expired authentication token",
      });
      ctx.close(4003, "Unauthorized");
    }
    return false;
  }
}

async function dispatchAuthenticatedMessage(
  ctx: RoomSocketContext,
  msg: ClientRoomWsMessage,
): Promise<void> {
  if (ctx.closed) {
    return;
  }
  switch (msg.type) {
    case "ping":
      ctx.send({
        type: "pong",
        clientTime: msg.clientTime,
        serverTime: Date.now(),
      });
      return;
    case "join-room":
      await handleJoinRoom(ctx, msg.roomId);
      return;
    case "leave-room":
      await handleLeaveRoom(ctx);
      return;
    case "update-config":
      await handleUpdateConfig(ctx, msg.config);
      return;
    case "set-ready":
      await handleSetReady(ctx, msg.ready);
      return;
    case "start-race":
      await handleStartRace(ctx);
      return;
    default:
      ctx.send({
        type: "error",
        code: "INVALID_STATE",
        message: `Unsupported message type "${msg.type}"`,
      });
  }
}

export function initWebSocketServer(
  httpServer: HttpServer,
  options: WebSocketServerOptions = {},
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;

  const instanceSockets = new Map<string, SocketRegistryEntry>();
  const pendingOperations = new Set<Promise<void>>();
  activeRegistries.add(instanceSockets);

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let isClosed = false;

  const trackOperation = (promise: Promise<void>): void => {
    const tracked = promise.finally(() => {
      pendingOperations.delete(tracked);
    });
    pendingOperations.add(tracked);
  };

  wss.on("error", (err) => {
    Logger.error(`WebSocketServer error: ${String(err)}`);
  });

  const startHeartbeatLoop = async (): Promise<void> => {
    const config = await getCachedConfiguration();
    if (isClosed) {
      return;
    }

    const intervalMs =
      options.heartbeatIntervalMs ?? config.rooms.heartbeatIntervalMs;
    const timeoutMs =
      options.heartbeatTimeoutMs ?? config.rooms.heartbeatTimeoutMs;

    heartbeatTimer = setInterval(() => {
      if (isClosed) {
        return;
      }
      const now = Date.now();
      for (const { ctx } of instanceSockets.values()) {
        if (now - ctx.lastSeenAt > timeoutMs) {
          ctx.ws.terminate();
          continue;
        }
        if (ctx.ws.readyState === WebSocket.OPEN) {
          ctx.ws.ping();
        }
      }
    }, intervalMs);
    heartbeatTimer.unref?.();
  };

  void startHeartbeatLoop();

  wss.on("connection", (ws: WebSocket) => {
    const connectionId = uuidv4();
    const ctx: RoomSocketContext = {
      connectionId,
      ws,
      uid: null,
      name: null,
      roomId: null,
      unsubscribeRoom: null,
      lastSeenAt: Date.now(),
      closed: false,
      isJoining: false,
      send: (msg) => sendWsMessage(ws, msg),
      close: (code, reason) => ws.close(code, reason),
    };

    let isAuthenticating = false;
    const preAuthQueue: ClientRoomWsMessage[] = [];

    const evict = (code: number, reason: string): void => {
      instanceSockets.delete(connectionId);
      if (ctx.unsubscribeRoom !== null) {
        const unsub = ctx.unsubscribeRoom;
        ctx.unsubscribeRoom = null;
        trackOperation(
          unsub().catch((err: unknown) => {
            Logger.error(`WS evict unsubscribe error: ${String(err)}`);
          }),
        );
      }
      ctx.roomId = null;
      ctx.closed = true;

      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(code, reason);
      }
    };

    instanceSockets.set(connectionId, { ctx, evict });

    const authTimer = setTimeout(() => {
      if (ctx.uid === null && !isAuthenticating && !ctx.closed) {
        ctx.send({
          type: "error",
          code: "UNAUTHORIZED",
          message: "Authentication timeout",
        });
        ctx.close(4003, "Authentication timeout");
      }
    }, authTimeoutMs);

    ws.on("error", (err) => {
      Logger.warning(`WS socket error (${connectionId}): ${String(err)}`);
    });

    ws.on("pong", () => {
      ctx.lastSeenAt = Date.now();
    });

    let messageQueue: Promise<void> = Promise.resolve();
    const runMessageHandler = (msg: ClientRoomWsMessage): void => {
      const previous = messageQueue;
      const queued = (async (): Promise<void> => {
        await previous;
        try {
          await dispatchAuthenticatedMessage(ctx, msg);
        } catch (err: unknown) {
          Logger.error(
            `WS handler error (${msg.type}) for ${ctx.uid}: ${String(err)}`,
          );
          if (!ctx.closed) {
            ctx.send({
              type: "error",
              code: "INTERNAL_ERROR",
              message: "Internal server error",
            });
          }
        }
      })();
      messageQueue = queued;
      trackOperation(queued);
    };

    ws.on("message", (raw) => {
      ctx.lastSeenAt = Date.now();

      let parsedJson: unknown;
      try {
        const text =
          typeof raw === "string"
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : raw instanceof ArrayBuffer
                ? Buffer.from(raw).toString("utf8")
                : raw.toString("utf8");
        parsedJson = JSON.parse(text);
      } catch {
        ctx.send({
          type: "error",
          code: "INVALID_STATE",
          message: "Invalid JSON payload",
        });
        return;
      }

      const parsed = ClientRoomWsMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        ctx.send({
          type: "error",
          code: "INVALID_STATE",
          message: "Invalid WebSocket message schema",
        });
        return;
      }

      const msg = parsed.data;

      if (ctx.uid === null) {
        if (isAuthenticating) {
          if (msg.type === "auth") {
            ctx.send({
              type: "error",
              code: "INVALID_STATE",
              message: "Authentication already in progress",
            });
            return;
          }
          if (preAuthQueue.length < MAX_PRE_AUTH_QUEUE) {
            preAuthQueue.push(msg);
          }
          return;
        }

        if (msg.type !== "auth") {
          ctx.send({
            type: "error",
            code: "UNAUTHORIZED",
            message: "First message must be auth",
          });
          ctx.close(4003, "Unauthorized");
          return;
        }

        clearTimeout(authTimer);
        isAuthenticating = true;
        trackOperation(
          (async () => {
            try {
              const authenticated = await authenticateSocket(ctx, msg.token);
              isAuthenticating = false;
              const queued = preAuthQueue.splice(0, preAuthQueue.length);
              if (!authenticated || ctx.closed) {
                return;
              }
              for (const queuedMsg of queued) {
                runMessageHandler(queuedMsg);
              }
            } catch (err: unknown) {
              isAuthenticating = false;
              preAuthQueue.length = 0;
              Logger.error(
                `Unexpected WS auth error (${connectionId}): ${String(err)}`,
              );
            }
          })(),
        );
        return;
      }

      if (msg.type === "auth") {
        return;
      }

      runMessageHandler(msg);
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      ctx.closed = true;
      preAuthQueue.length = 0;
      instanceSockets.delete(connectionId);
      trackOperation(
        handleDisconnect(ctx).catch((err: unknown) => {
          Logger.error(
            `WS disconnect cleanup error (${connectionId}): ${String(err)}`,
          );
        }),
      );
    });
  });

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    try {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname !== "/ws") {
        socket.destroy();
        return;
      }

      const config = await getCachedConfiguration();
      if (isClosed) {
        socket.destroy();
        return;
      }
      if (!config.rooms.enabled) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } catch {
      socket.destroy();
    }
  };

  httpServer.on("upgrade", (req, socket, head) => {
    void handleUpgrade(req, socket, head);
  });

  const cleanupResources = (): void => {
    isClosed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    activeRegistries.delete(instanceSockets);
    instanceSockets.clear();
  };

  wss.on("close", cleanupResources);

  serverCloseHandlers.set(wss, async () => {
    cleanupResources();
    for (const client of wss.clients) {
      client.close(1001, "Server shutting down");
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    while (pendingOperations.size > 0) {
      await Promise.allSettled([...pendingOperations]);
    }
    if (activeRegistries.size === 0) {
      clearAllScheduledRoomTimers();
      await closePubSub();
    }
  });

  return wss;
}

export async function closeWebSocketServer(
  wss: WebSocketServer,
): Promise<void> {
  const closeHandler = serverCloseHandlers.get(wss);
  if (closeHandler !== undefined) {
    await closeHandler();
    return;
  }

  for (const client of wss.clients) {
    client.close(1001, "Server shutting down");
  }
  await new Promise<void>((resolve) => {
    wss.close(() => resolve());
  });
  if (activeRegistries.size === 0) {
    await closePubSub();
  }
}
