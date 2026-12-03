import * as RoomDal from "../dal/room";
import { getCachedConfiguration } from "../init/configuration";
import Logger from "../utils/logger";
import { publishRoomEvent } from "./pubsub";

export type RoundCutoffHandler = (
  roomId: string,
  roundId: string,
) => Promise<void> | void;

type ScheduledRoundTimers = {
  roundId: string;
  startTimer: ReturnType<typeof setTimeout> | null;
  endTimer: ReturnType<typeof setTimeout> | null;
};

const roomTimers = new Map<string, ScheduledRoundTimers>();
let roundCutoffHandler: RoundCutoffHandler | null = null;

/**
 * Registers the cutoff handler invoked when a round reaches `endTime`
 * (used by Slice 7 finalization).
 */
export function registerRoundCutoffHandler(
  handler: RoundCutoffHandler | null,
): void {
  roundCutoffHandler = handler;
}

/**
 * Cancels scheduled countdown/cutoff timers for a room (optionally scoped to a specific roundId).
 */
export function cancelRoundTimers(roomId: string, roundId?: string): void {
  const entry = roomTimers.get(roomId);
  if (entry === undefined) {
    return;
  }
  if (roundId !== undefined && entry.roundId !== roundId) {
    return;
  }
  if (entry.startTimer !== null) {
    clearTimeout(entry.startTimer);
  }
  if (entry.endTimer !== null) {
    clearTimeout(entry.endTimer);
  }
  roomTimers.delete(roomId);
}

/**
 * Clears all in-process scheduled room timers (used on graceful server shutdown).
 */
export function clearAllScheduledRoomTimers(): void {
  for (const roomId of [...roomTimers.keys()]) {
    cancelRoundTimers(roomId);
  }
}

/**
 * Schedules the authoritative countdown -> competing transition at `roundStartTime`
 * and the `endTime` cutoff hook, guarded by atomic Redis Lua checks.
 */
export function scheduleRoundTimers(options: {
  roomId: string;
  roundId: string;
  roundStartTime: number;
  endTime: number;
  activeRoomTtlSeconds: number;
  onEndCutoff?: RoundCutoffHandler;
}): void {
  const {
    roomId,
    roundId,
    roundStartTime,
    endTime,
    activeRoomTtlSeconds,
    onEndCutoff,
  } = options;

  cancelRoundTimers(roomId);

  const entry: ScheduledRoundTimers = {
    roundId,
    startTimer: null,
    endTimer: null,
  };
  roomTimers.set(roomId, entry);

  const startDelayMs = Math.max(0, roundStartTime - Date.now());
  entry.startTimer = setTimeout(() => {
    entry.startTimer = null;
    const current = roomTimers.get(roomId);
    if (current?.roundId !== roundId) {
      return;
    }

    void (async () => {
      try {
        const result = await RoomDal.transitionToCompeting({
          roomId,
          roundId,
          activeRoomTtlSeconds,
        });
        if (!result.ok) {
          cancelRoundTimers(roomId, roundId);
          if (result.reason === "NOT_ENOUGH_PLAYERS") {
            const cfg = await getCachedConfiguration();
            const aborted = await RoomDal.abortCountdown({
              roomId,
              roundId,
              emptyRoomTtlSeconds: cfg.rooms.emptyRoomTtlSeconds,
              activeRoomTtlSeconds,
            });
            if (aborted.aborted) {
              if (aborted.hostChanged && aborted.remaining > 0) {
                await publishRoomEvent(roomId, {
                  type: "host-changed",
                  hostUid: aborted.newHostUid,
                });
              }
              await publishRoomEvent(roomId, {
                type: "countdown-aborted",
                reason: "Not enough players remaining",
              });
            }
          }
          return;
        }
        await publishRoomEvent(roomId, {
          type: "race-started",
          roundId,
          serverTime: Date.now(),
        });
      } catch (err: unknown) {
        cancelRoundTimers(roomId, roundId);
        Logger.error(
          `Failed to transition room ${roomId} round ${roundId} to competing: ${String(err)}`,
        );
      }
    })();
  }, startDelayMs);
  entry.startTimer.unref?.();

  const endDelayMs = Math.max(0, endTime - Date.now());
  entry.endTimer = setTimeout(() => {
    entry.endTimer = null;
    const current = roomTimers.get(roomId);
    if (current?.roundId === roundId) {
      roomTimers.delete(roomId);
    }

    const cutoff = onEndCutoff ?? roundCutoffHandler;
    if (cutoff === null) {
      return;
    }
    void Promise.resolve(cutoff(roomId, roundId)).catch((err: unknown) => {
      Logger.error(
        `Room ${roomId} round ${roundId} cutoff handler failed: ${String(err)}`,
      );
    });
  }, endDelayMs);
  entry.endTimer.unref?.();
}
