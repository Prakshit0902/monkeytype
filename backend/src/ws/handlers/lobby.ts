import {
  RoomWsErrorCode,
  ServerRoomWsMessage,
} from "@monkeytype/contracts/room-ws";
import {
  RoomConfig,
  RoomConfigSchema,
  RoomSnapshot,
} from "@monkeytype/schemas/rooms";
import * as RoomDal from "../../dal/room";
import { getCachedConfiguration } from "../../init/configuration";
import { publishRoomEvent, subscribeRoom } from "../pubsub";
import { cancelRoundTimers, scheduleRoundTimers } from "../room-scheduler";
import { evictSocketByConnectionId, RoomSocketContext } from "../server";

const ERROR_MESSAGES: Record<
  | "ROOM_NOT_FOUND"
  | "ROOM_ALREADY_STARTED"
  | "ROOM_FULL"
  | "ALREADY_IN_ANOTHER_ROOM",
  string
> = {
  ROOM_NOT_FOUND: "Room not found or expired",
  ROOM_ALREADY_STARTED: "Room has already started",
  ROOM_FULL: "Room is full",
  ALREADY_IN_ANOTHER_ROOM: "You are already active in another room",
};

async function publishLeaveOutcome(
  roomId: string,
  uid: string,
  reason: "left" | "disconnected",
  result: RoomDal.LeaveRoomResult,
): Promise<void> {
  if (!result.left) {
    return;
  }

  if (result.countdownAborted) {
    cancelRoundTimers(roomId);
  }

  await publishRoomEvent(roomId, {
    type: "participant-left",
    uid,
    newHostUid: result.hostChanged ? result.newHostUid : undefined,
    reason,
  });

  if (result.hostChanged && result.remaining > 0) {
    await publishRoomEvent(roomId, {
      type: "host-changed",
      hostUid: result.newHostUid,
    });
  }

  if (result.countdownAborted) {
    await publishRoomEvent(roomId, {
      type: "countdown-aborted",
      reason: "Not enough players remaining",
    });
  }

  if (result.markedDnf) {
    await publishRoomEvent(roomId, {
      type: "player-finished",
      uid,
      status: "dnf",
    });
  }
}

async function rollbackMidJoin(
  ctx: RoomSocketContext,
  roomId: string,
  uid: string,
  emptyRoomTtlSeconds: number,
  activeRoomTtlSeconds: number,
): Promise<void> {
  const leaveResult = await RoomDal.leaveRoom({
    roomId,
    uid,
    connectionId: ctx.connectionId,
    emptyRoomTtlSeconds,
    activeRoomTtlSeconds,
  });

  await publishLeaveOutcome(roomId, uid, "disconnected", leaveResult);
}

export async function handleJoinRoom(
  ctx: RoomSocketContext,
  roomId: string,
): Promise<void> {
  if (ctx.closed || ctx.isJoining) {
    return;
  }

  if (ctx.uid === null || ctx.name === null) {
    ctx.send({
      type: "error",
      code: "UNAUTHORIZED",
      message: "Socket is not authenticated",
    });
    return;
  }

  if (ctx.roomId === roomId) {
    return;
  }

  if (ctx.roomId !== null) {
    ctx.send({
      type: "error",
      code: "ALREADY_IN_ANOTHER_ROOM",
      message: "Leave your current room before joining another",
    });
    return;
  }

  ctx.isJoining = true;
  const uid = ctx.uid;
  const name = ctx.name;

  try {
    const config = await getCachedConfiguration();
    if (ctx.closed) {
      return;
    }

    const result = await RoomDal.joinRoom({
      roomId,
      uid,
      name,
      connectionId: ctx.connectionId,
      activeRoomTtlSeconds: config.rooms.activeRoomTtlSeconds,
    });

    if (!result.ok) {
      if (!ctx.closed) {
        ctx.send({
          type: "error",
          code: result.code,
          message: ERROR_MESSAGES[result.code],
        });
      }
      return;
    }

    if (ctx.closed) {
      await rollbackMidJoin(
        ctx,
        roomId,
        uid,
        config.rooms.emptyRoomTtlSeconds,
        config.rooms.activeRoomTtlSeconds,
      );
      return;
    }

    const isReplacement =
      result.previousConnectionId !== "" &&
      result.previousConnectionId !== ctx.connectionId;

    if (isReplacement) {
      evictSocketByConnectionId(
        result.previousConnectionId,
        4001,
        "Replaced by newer connection",
      );
    }

    const unsubscribe = await subscribeRoom(
      roomId,
      (event: ServerRoomWsMessage) => {
        ctx.send(event);
      },
    );

    if (ctx.closed) {
      await unsubscribe();
      await rollbackMidJoin(
        ctx,
        roomId,
        uid,
        config.rooms.emptyRoomTtlSeconds,
        config.rooms.activeRoomTtlSeconds,
      );
      return;
    }

    ctx.roomId = roomId;
    ctx.unsubscribeRoom = unsubscribe;
    ctx.isJoining = false;

    ctx.send({
      type: "room-snapshot",
      snapshot: result.snapshot,
    });

    if (!isReplacement) {
      await publishRoomEvent(roomId, {
        type: "participant-joined",
        participant: result.participant,
      });
    }
  } finally {
    ctx.isJoining = false;
  }
}

async function leaveCurrentRoom(
  ctx: RoomSocketContext,
  reason: "left" | "disconnected",
): Promise<void> {
  const unsubscribe = ctx.unsubscribeRoom;
  const roomId = ctx.roomId;
  const uid = ctx.uid;

  ctx.unsubscribeRoom = null;
  ctx.roomId = null;

  if (unsubscribe !== null) {
    await unsubscribe();
  }

  if (uid === null || roomId === null) {
    return;
  }

  const config = await getCachedConfiguration();
  const result = await RoomDal.leaveRoom({
    roomId,
    uid,
    connectionId: ctx.connectionId,
    emptyRoomTtlSeconds: config.rooms.emptyRoomTtlSeconds,
    activeRoomTtlSeconds: config.rooms.activeRoomTtlSeconds,
  });

  await publishLeaveOutcome(roomId, uid, reason, result);
}

export async function handleLeaveRoom(ctx: RoomSocketContext): Promise<void> {
  await leaveCurrentRoom(ctx, "left");
}

export async function handleDisconnect(ctx: RoomSocketContext): Promise<void> {
  await leaveCurrentRoom(ctx, "disconnected");
}

export function canStartRoom(snapshot: RoomSnapshot): boolean {
  return (
    snapshot.state === "idle" &&
    snapshot.participants.length >= 2 &&
    snapshot.participants.every((p) => p.ready)
  );
}

const LOBBY_CONTROL_ERROR_MESSAGES: Partial<Record<RoomWsErrorCode, string>> = {
  ROOM_NOT_FOUND: "Room not found or expired",
  INVALID_STATE: "Action is only allowed while room is idle",
  NOT_HOST: "Only the room host can perform this action",
  INVALID_CONFIG:
    "Invalid room configuration or maxPlayers is below current player count",
  FORBIDDEN: "You are not a participant in this room",
  NOT_ENOUGH_PLAYERS: "At least 2 players are required to start a race",
  PLAYERS_NOT_READY: "All players must be ready before starting",
};

export async function handleUpdateConfig(
  ctx: RoomSocketContext,
  rawConfig: RoomConfig,
): Promise<void> {
  if (ctx.closed) return;

  if (ctx.uid === null || ctx.roomId === null) {
    ctx.send({
      type: "error",
      code: ctx.uid === null ? "UNAUTHORIZED" : "INVALID_STATE",
      message:
        ctx.uid === null
          ? "Socket is not authenticated"
          : "You must join a room first",
    });
    return;
  }

  const parsed = RoomConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    ctx.send({
      type: "error",
      code: "INVALID_CONFIG",
      message: parsed.error.issues[0]?.message ?? "Invalid room configuration",
    });
    return;
  }

  const nextConfig = parsed.data;
  const serverConfig = await getCachedConfiguration();
  if (ctx.closed) return;

  const ruleError = RoomDal.validateRoomConfigForServer(
    nextConfig,
    serverConfig.rooms,
  );
  if (ruleError !== null) {
    ctx.send({
      type: "error",
      code: "INVALID_CONFIG",
      message: ruleError,
    });
    return;
  }

  const result = await RoomDal.updateRoomConfig({
    roomId: ctx.roomId,
    uid: ctx.uid,
    config: nextConfig,
    activeRoomTtlSeconds: serverConfig.rooms.activeRoomTtlSeconds,
  });

  if (!result.ok && !ctx.closed) {
    ctx.send({
      type: "error",
      code: result.code,
      message:
        LOBBY_CONTROL_ERROR_MESSAGES[result.code] ??
        "Failed to update room configuration",
    });
  }
}

export async function handleSetReady(
  ctx: RoomSocketContext,
  ready: boolean,
): Promise<void> {
  if (ctx.closed) return;

  if (ctx.uid === null || ctx.roomId === null) {
    ctx.send({
      type: "error",
      code: ctx.uid === null ? "UNAUTHORIZED" : "INVALID_STATE",
      message:
        ctx.uid === null
          ? "Socket is not authenticated"
          : "You must join a room first",
    });
    return;
  }

  const serverConfig = await getCachedConfiguration();
  if (ctx.closed) return;

  const result = await RoomDal.setParticipantReady({
    roomId: ctx.roomId,
    uid: ctx.uid,
    ready,
    activeRoomTtlSeconds: serverConfig.rooms.activeRoomTtlSeconds,
  });

  if (!result.ok && !ctx.closed) {
    ctx.send({
      type: "error",
      code: result.code,
      message:
        LOBBY_CONTROL_ERROR_MESSAGES[result.code] ??
        "Failed to update ready state",
    });
  }
}

export async function handleStartRace(ctx: RoomSocketContext): Promise<void> {
  if (ctx.closed) return;

  if (ctx.uid === null || ctx.roomId === null) {
    ctx.send({
      type: "error",
      code: ctx.uid === null ? "UNAUTHORIZED" : "INVALID_STATE",
      message:
        ctx.uid === null
          ? "Socket is not authenticated"
          : "You must join a room first",
    });
    return;
  }

  const serverConfig = await getCachedConfiguration();
  if (ctx.closed) return;

  const roomId = ctx.roomId;
  const result = await RoomDal.startCountdown({
    roomId,
    uid: ctx.uid,
    countdownMs: serverConfig.rooms.countdownMs,
    submitGraceMs: serverConfig.rooms.submitGraceMs,
    maxWordsRoundSeconds: serverConfig.rooms.maxWordsRoundSeconds,
    activeRoomTtlSeconds: serverConfig.rooms.activeRoomTtlSeconds,
  });

  if (!result.ok) {
    if (!ctx.closed) {
      ctx.send({
        type: "error",
        code: result.code,
        message:
          LOBBY_CONTROL_ERROR_MESSAGES[result.code] ??
          "Failed to start race countdown",
      });
    }
    return;
  }

  const startsInMs = Math.max(0, result.roundStartTime - Date.now());
  try {
    scheduleRoundTimers({
      roomId,
      roundId: result.roundId,
      roundStartTime: result.roundStartTime,
      endTime: result.endTime,
      activeRoomTtlSeconds: serverConfig.rooms.activeRoomTtlSeconds,
    });

    await publishRoomEvent(roomId, {
      type: "race-countdown",
      roundId: result.roundId,
      config: result.config,
      startsInMs,
      durationMs: result.durationMs,
      seed: result.roundSeed,
      ...(result.quoteId !== undefined ? { quoteId: result.quoteId } : {}),
    });
  } catch (err: unknown) {
    cancelRoundTimers(roomId, result.roundId);
    await RoomDal.abortCountdown({
      roomId,
      roundId: result.roundId,
      emptyRoomTtlSeconds: serverConfig.rooms.emptyRoomTtlSeconds,
      activeRoomTtlSeconds: serverConfig.rooms.activeRoomTtlSeconds,
    }).catch(() => undefined);
    throw err;
  }
}
