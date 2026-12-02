import type { Redis } from "ioredis";
import {
  ServerRoomWsMessage,
  ServerRoomWsMessageSchema,
} from "@monkeytype/contracts/room-ws";
import * as RedisClient from "../init/redis";
import Logger from "../utils/logger";

export type RoomEventListener = (event: ServerRoomWsMessage) => void;

const CHANNEL_PREFIX = "room:events:";

let subscriber: Redis | null = null;
let subscriberInitPromise: Promise<Redis | null> | null = null;
const roomListeners = new Map<string, Set<RoomEventListener>>();
const roomOpQueues = new Map<string, Promise<void>>();

export function roomEventChannel(roomId: string): string {
  return `${CHANNEL_PREFIX}${roomId}`;
}

async function enqueueRoomOp(
  roomId: string,
  op: () => Promise<void>,
): Promise<void> {
  const previous = roomOpQueues.get(roomId) ?? Promise.resolve();
  const next = previous.then(op, op).finally(() => {
    if (roomOpQueues.get(roomId) === next) {
      roomOpQueues.delete(roomId);
    }
  });
  roomOpQueues.set(roomId, next);
  await next;
}

async function ensureSubscriber(): Promise<Redis | null> {
  if (subscriber !== null && subscriber.status !== "end") {
    return subscriber;
  }
  if (subscriberInitPromise !== null) {
    return await subscriberInitPromise;
  }

  subscriberInitPromise = (async () => {
    const dup = RedisClient.createSubscriberConnection();
    if (dup === null) {
      return null;
    }

    dup.on("message", (channel: string, raw: string) => {
      if (!channel.startsWith(CHANNEL_PREFIX)) return;
      const roomId = channel.slice(CHANNEL_PREFIX.length);
      const listeners = roomListeners.get(roomId);
      if (listeners === undefined || listeners.size === 0) return;

      let parsedData: ServerRoomWsMessage;
      try {
        const parsed = ServerRoomWsMessageSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          Logger.error(`Invalid room Pub/Sub payload for ${roomId}`);
          return;
        }
        parsedData = parsed.data;
      } catch (err) {
        Logger.error(`Failed to parse room Pub/Sub payload: ${String(err)}`);
        return;
      }

      for (const listener of [...listeners]) {
        try {
          listener(parsedData);
        } catch (err) {
          Logger.error(
            `Room Pub/Sub listener error for ${roomId}: ${String(err)}`,
          );
        }
      }
    });

    dup.on("error", (err) => {
      Logger.error(`Redis Pub/Sub subscriber error: ${String(err)}`);
    });

    const clearIfCurrent = (): void => {
      if (subscriber === dup) {
        subscriber = null;
      }
    };
    dup.on("end", clearIfCurrent);
    dup.on("close", clearIfCurrent);

    if (dup.status === "wait") {
      await dup.connect();
    }

    subscriber = dup;
    return subscriber;
  })();

  try {
    return await subscriberInitPromise;
  } finally {
    subscriberInitPromise = null;
  }
}

export async function subscribeRoom(
  roomId: string,
  listener: RoomEventListener,
): Promise<() => Promise<void>> {
  let listeners = roomListeners.get(roomId);
  if (listeners === undefined) {
    listeners = new Set();
    roomListeners.set(roomId, listeners);
  }
  listeners.add(listener);

  await enqueueRoomOp(roomId, async () => {
    const current = roomListeners.get(roomId);
    if (current === undefined || current.size === 0) {
      return;
    }
    const sub = await ensureSubscriber();
    if (sub !== null) {
      await sub.subscribe(roomEventChannel(roomId));
    }
  });

  let unsubscribed = false;
  return async () => {
    if (unsubscribed) return;
    unsubscribed = true;

    const current = roomListeners.get(roomId);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) {
      roomListeners.delete(roomId);
      await enqueueRoomOp(roomId, async () => {
        const latest = roomListeners.get(roomId);
        if (latest !== undefined && latest.size > 0) {
          return;
        }
        if (subscriber !== null) {
          await subscriber
            .unsubscribe(roomEventChannel(roomId))
            .catch((err: unknown) => {
              Logger.error(
                `Failed to unsubscribe from ${roomEventChannel(roomId)}: ${String(err)}`,
              );
            });
        }
      });
    }
  };
}

export async function publishRoomEvent(
  roomId: string,
  event: ServerRoomWsMessage,
): Promise<void> {
  const connection = RedisClient.getConnection();
  if (connection === null) {
    return;
  }
  await connection.publish(roomEventChannel(roomId), JSON.stringify(event));
}

export async function closePubSub(): Promise<void> {
  roomListeners.clear();
  roomOpQueues.clear();
  if (subscriber !== null) {
    const current = subscriber;
    subscriber = null;
    await current.quit().catch((err: unknown) => {
      Logger.error(`Failed to close Redis Pub/Sub subscriber: ${String(err)}`);
    });
  }
}
