import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import {
  RoomConfig,
  RoomConfigSchema,
  RoomParticipant,
  RoomParticipantSchema,
  RoomSnapshot,
  RoomState,
  RoomStateSchema,
  RoomType,
  RoomTypeSchema,
} from "@monkeytype/schemas/rooms";
import { parseWithSchema as parseJsonWithSchema } from "@monkeytype/util/json";
import {
  Configuration,
  ValidModeRule,
} from "@monkeytype/schemas/configuration";
import * as RedisClient from "../init/redis";
import type { RedisConnectionWithCustomMethods } from "../init/redis";
import MonkeyError from "../utils/error";
import { matchesAPattern } from "../utils/misc";

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 8;
const MAX_CODE_RETRIES = 5;

export function roomMetaKey(roomId: string): string {
  return `room:${roomId}:meta`;
}

export function roomParticipantsKey(roomId: string): string {
  return `room:${roomId}:participants`;
}

export function roomOrderKey(roomId: string): string {
  return `room:${roomId}:order`;
}

export function roomSubmissionsKey(roomId: string): string {
  return `room:${roomId}:submissions`;
}

export function roomCodeKey(code: string): string {
  return `roomcode:${code.trim().toUpperCase()}`;
}

export function userActiveRoomKey(uid: string): string {
  return `user:${uid}:activeRoom`;
}

export type RoomMeta = {
  roomId: string;
  code: string;
  type: RoomType;
  creatorUid: string | null;
  hostUid: string | null;
  state: RoomState;
  config: RoomConfig;
  roundId: string;
  roundSeed: string;
  quoteId: string;
  roundStartTime: number;
  endTime: number;
  starterCount: number;
  createdAt: number;
  updatedAt: number;
};

export type RoomMetaWithCount = RoomMeta & {
  participantCount: number;
};

function requireRedis(): RedisConnectionWithCustomMethods {
  if (!RedisClient.isConnected()) {
    throw new MonkeyError(503, "Competitive rooms require Redis");
  }
  const connection = RedisClient.getConnection();
  if (connection === null) {
    throw new MonkeyError(503, "Competitive rooms require Redis");
  }
  return connection;
}

function generateRoomCode(): string {
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function parseRoomMetaHash(raw: Record<string, string>): RoomMeta | null {
  if (Object.keys(raw).length === 0 || raw["roomId"] === undefined) {
    return null;
  }

  const configJson = raw["config"];
  if (configJson === undefined) {
    return null;
  }

  const config = parseJsonWithSchema(configJson, RoomConfigSchema);
  const type = RoomTypeSchema.parse(raw["type"]);
  const state = RoomStateSchema.parse(raw["state"]);

  return {
    roomId: raw["roomId"],
    code: raw["code"] ?? "",
    type,
    creatorUid:
      raw["creatorUid"] !== undefined && raw["creatorUid"] !== ""
        ? raw["creatorUid"]
        : null,
    hostUid:
      raw["hostUid"] !== undefined && raw["hostUid"] !== ""
        ? raw["hostUid"]
        : null,
    state,
    config,
    roundId: raw["roundId"] ?? "",
    roundSeed: raw["roundSeed"] ?? "",
    quoteId: raw["quoteId"] ?? "",
    roundStartTime: Number(raw["roundStartTime"] ?? 0),
    endTime: Number(raw["endTime"] ?? 0),
    starterCount: Number(raw["starterCount"] ?? 0),
    createdAt: Number(raw["createdAt"] ?? 0),
    updatedAt: Number(raw["updatedAt"] ?? 0),
  };
}

export async function createRoom(options: {
  uid: string;
  config: RoomConfig;
  emptyRoomTtlSeconds: number;
}): Promise<{
  roomId: string;
  code: string;
  config: RoomConfig;
  expiresAt: number;
}> {
  const connection = requireRedis();
  const { uid, config, emptyRoomTtlSeconds } = options;
  const configJson = JSON.stringify(config);

  for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
    const roomId = uuidv4();
    const code = generateRoomCode();
    const now = Date.now();

    const [ok, reason] = await connection.roomCreate(
      3,
      roomMetaKey(roomId),
      roomCodeKey(code),
      userActiveRoomKey(uid),
      roomId,
      code,
      uid,
      configJson,
      String(now),
      String(emptyRoomTtlSeconds),
    );

    if (ok === 1) {
      return {
        roomId,
        code,
        config,
        expiresAt: now + emptyRoomTtlSeconds * 1000,
      };
    }

    if (reason === "ALREADY_IN_ROOM") {
      throw new MonkeyError(409, "You already have an active room");
    }

    if (reason !== "CODE_COLLISION" && reason !== "ROOM_EXISTS") {
      throw new MonkeyError(500, `Failed to create room: ${reason}`);
    }
  }

  throw new MonkeyError(
    500,
    "Failed to allocate a unique room code. Please try again.",
  );
}

export async function getRoomMetaById(
  roomId: string,
): Promise<RoomMetaWithCount | null> {
  const connection = requireRedis();

  const pipelineResults = await connection
    .pipeline()
    .hgetall(roomMetaKey(roomId))
    .hlen(roomParticipantsKey(roomId))
    .exec();

  if (pipelineResults === null) {
    throw new MonkeyError(503, "Competitive rooms require Redis");
  }

  const [metaErr, metaValue] = pipelineResults[0] ?? [];
  const [countErr, countValue] = pipelineResults[1] ?? [];
  if (metaErr !== null && metaErr !== undefined) {
    throw metaErr;
  }
  if (countErr !== null && countErr !== undefined) {
    throw countErr;
  }

  const rawMeta = (metaValue ?? {}) as Record<string, string>;
  const participantCount = Number(countValue ?? 0);

  const parsed = parseRoomMetaHash(rawMeta);
  if (parsed === null) {
    return null;
  }

  return {
    ...parsed,
    participantCount,
  };
}

export async function getRoomMetaByCode(
  code: string,
): Promise<RoomMetaWithCount | null> {
  const connection = requireRedis();
  const roomId = await connection.get(roomCodeKey(code));
  if (roomId === null || roomId === "") {
    return null;
  }

  return await getRoomMetaById(roomId);
}

const StoredParticipantJsonSchema = z
  .object({
    connectionId: z.string().optional(),
  })
  .passthrough();

function parsePublicParticipant(json: string): RoomParticipant {
  const { connectionId: _connectionId, ...publicFields } = parseJsonWithSchema(
    json,
    StoredParticipantJsonSchema,
  );
  return RoomParticipantSchema.parse(publicFields);
}

export type JoinRoomResult =
  | {
      ok: true;
      previousConnectionId: string;
      participant: RoomParticipant;
      snapshot: RoomSnapshot;
    }
  | {
      ok: false;
      code:
        | "ROOM_NOT_FOUND"
        | "ROOM_ALREADY_STARTED"
        | "ROOM_FULL"
        | "ALREADY_IN_ANOTHER_ROOM";
      activeRoomId?: string;
    };

export type LeaveRoomResult = {
  left: boolean;
  reason: string;
  hostChanged: boolean;
  newHostUid: string | null;
  remaining: number;
  countdownAborted: boolean;
  markedDnf: boolean;
};

export async function getRoomSnapshot(
  roomId: string,
): Promise<RoomSnapshot | null> {
  const connection = requireRedis();

  const pipelineResults = await connection
    .pipeline()
    .hgetall(roomMetaKey(roomId))
    .hgetall(roomParticipantsKey(roomId))
    .zrange(roomOrderKey(roomId), 0, -1)
    .exec();

  if (pipelineResults === null) {
    throw new MonkeyError(503, "Competitive rooms require Redis");
  }

  const [metaErr, metaVal] = pipelineResults[0] ?? [];
  const [partErr, partVal] = pipelineResults[1] ?? [];
  const [orderErr, orderVal] = pipelineResults[2] ?? [];
  if (metaErr !== null && metaErr !== undefined) throw metaErr;
  if (partErr !== null && partErr !== undefined) throw partErr;
  if (orderErr !== null && orderErr !== undefined) throw orderErr;

  const meta = parseRoomMetaHash((metaVal ?? {}) as Record<string, string>);
  if (meta === null) {
    return null;
  }

  const rawParticipants = (partVal ?? {}) as Record<string, string>;
  const order = (orderVal ?? []) as string[];

  const participantMap = new Map<string, RoomParticipant>();
  for (const [uid, json] of Object.entries(rawParticipants)) {
    const parsed = parsePublicParticipant(json);
    participantMap.set(uid, parsed);
  }

  const participants: RoomParticipant[] = [];
  for (const uid of order) {
    const p = participantMap.get(uid);
    if (p !== undefined) {
      participants.push(p);
      participantMap.delete(uid);
    }
  }
  for (const p of participantMap.values()) {
    participants.push(p);
  }

  return {
    roomId: meta.roomId,
    code: meta.code,
    type: meta.type,
    state: meta.state,
    creatorUid: meta.creatorUid,
    hostUid: meta.hostUid,
    config: meta.config,
    participants,
  };
}

export async function joinRoom(options: {
  roomId: string;
  uid: string;
  name: string;
  connectionId: string;
  activeRoomTtlSeconds: number;
}): Promise<JoinRoomResult> {
  const connection = requireRedis();
  const { roomId, uid, name, connectionId, activeRoomTtlSeconds } = options;
  // third -> previous connection id , fourth -> json encoded participants list
  const [ok, reason, third, fourth] = await connection.roomJoin(
    4,
    roomMetaKey(roomId),
    roomParticipantsKey(roomId),
    roomOrderKey(roomId),
    userActiveRoomKey(uid),
    roomId,
    uid,
    name,
    connectionId,
    String(Date.now()),
    String(activeRoomTtlSeconds),
  );

  if (ok !== 1) {
    if (reason === "ALREADY_IN_ANOTHER_ROOM") {
      return {
        ok: false,
        code: "ALREADY_IN_ANOTHER_ROOM",
        activeRoomId: third,
      };
    }
    if (
      reason === "ROOM_NOT_FOUND" ||
      reason === "ROOM_ALREADY_STARTED" ||
      reason === "ROOM_FULL"
    ) {
      return { ok: false, code: reason };
    }
    throw new MonkeyError(500, `Failed to join room: ${reason}`);
  }

  const participant = parsePublicParticipant(fourth ?? "{}");
  const snapshot = await getRoomSnapshot(roomId);
  if (snapshot === null) {
    return { ok: false, code: "ROOM_NOT_FOUND" };
  }

  return {
    ok: true,
    previousConnectionId: third ?? "",
    participant,
    snapshot,
  };
}

export async function leaveRoom(options: {
  roomId: string;
  uid: string;
  connectionId?: string;
  emptyRoomTtlSeconds: number;
  activeRoomTtlSeconds: number;
}): Promise<LeaveRoomResult> {
  const connection = requireRedis();
  const {
    roomId,
    uid,
    connectionId = "",
    emptyRoomTtlSeconds,
    activeRoomTtlSeconds,
  } = options;

  const [
    ok,
    reason,
    hostChangedRaw,
    newHostRaw,
    remainingRaw,
    countdownAbortedRaw,
    markedDnfRaw,
  ] = await connection.roomLeave(
    5,
    roomMetaKey(roomId),
    roomParticipantsKey(roomId),
    roomOrderKey(roomId),
    userActiveRoomKey(uid),
    roomSubmissionsKey(roomId),
    roomId,
    uid,
    connectionId,
    String(Date.now()),
    String(emptyRoomTtlSeconds),
    String(activeRoomTtlSeconds),
  );

  return {
    left: ok === 1,
    reason,
    hostChanged: hostChangedRaw === 1,
    newHostUid:
      newHostRaw !== undefined && newHostRaw !== "" ? newHostRaw : null,
    remaining: remainingRaw ?? 0,
    countdownAborted: countdownAbortedRaw === 1,
    markedDnf: markedDnfRaw === 1,
  };
}

export function isValidRoomMode(
  config: RoomConfig,
  validModeRules: ValidModeRule[],
): boolean {
  return validModeRules.some((rule) => {
    try {
      return (
        matchesAPattern(config.language, rule.language) &&
        matchesAPattern(config.mode, rule.mode) &&
        matchesAPattern(config.mode2, rule.mode2)
      );
    } catch {
      return false;
    }
  });
}

export function validateRoomConfigForServer(
  config: RoomConfig,
  roomsConfig: Configuration["rooms"],
): string | null {
  if (config.maxPlayers > roomsConfig.maxPlayersPerRoom) {
    return `maxPlayers cannot exceed ${roomsConfig.maxPlayersPerRoom}`;
  }

  if (
    roomsConfig.validModeRules.length > 0 &&
    !isValidRoomMode(config, roomsConfig.validModeRules)
  ) {
    return "Room configuration is not allowed by server rules";
  }

  return null;
}

export type UpdateRoomConfigResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "ROOM_NOT_FOUND"
        | "INVALID_STATE"
        | "NOT_HOST"
        | "INVALID_CONFIG"
        | "FORBIDDEN";
    };

export async function updateRoomConfig(options: {
  roomId: string;
  uid: string;
  config: RoomConfig;
  activeRoomTtlSeconds: number;
}): Promise<UpdateRoomConfigResult> {
  const connection = requireRedis();
  const { roomId, uid, config, activeRoomTtlSeconds } = options;

  const [ok, reason] = await connection.roomUpdateConfig(
    3,
    roomMetaKey(roomId),
    roomParticipantsKey(roomId),
    roomOrderKey(roomId),
    uid,
    JSON.stringify(config),
    String(Date.now()),
    String(activeRoomTtlSeconds),
  );

  if (ok === 1) {
    return { ok: true };
  }

  if (
    reason === "ROOM_NOT_FOUND" ||
    reason === "INVALID_STATE" ||
    reason === "NOT_HOST" ||
    reason === "INVALID_CONFIG"
  ) {
    return { ok: false, code: reason };
  }

  if (reason === "NOT_IN_ROOM") {
    return { ok: false, code: "FORBIDDEN" };
  }

  throw new MonkeyError(500, `Failed to update room config: ${reason}`);
}

export type SetParticipantReadyResult =
  | { ok: true; ready: boolean }
  | {
      ok: false;
      code: "ROOM_NOT_FOUND" | "INVALID_STATE" | "FORBIDDEN";
    };

export async function setParticipantReady(options: {
  roomId: string;
  uid: string;
  ready: boolean;
  activeRoomTtlSeconds: number;
}): Promise<SetParticipantReadyResult> {
  const connection = requireRedis();
  const { roomId, uid, ready, activeRoomTtlSeconds } = options;

  const [ok, reason, readyNum] = await connection.roomSetReady(
    3,
    roomMetaKey(roomId),
    roomParticipantsKey(roomId),
    roomOrderKey(roomId),
    uid,
    ready ? "1" : "0",
    String(Date.now()),
    String(activeRoomTtlSeconds),
  );

  if (ok === 1) {
    return { ok: true, ready: readyNum === 1 };
  }

  if (reason === "ROOM_NOT_FOUND" || reason === "INVALID_STATE") {
    return { ok: false, code: reason };
  }

  if (reason === "NOT_IN_ROOM") {
    return { ok: false, code: "FORBIDDEN" };
  }

  throw new MonkeyError(500, `Failed to update ready state: ${reason}`);
}

export function computeRoundDurationMs(
  config: RoomConfig,
  maxWordsRoundSeconds: number,
): number {
  if (config.mode === "time") {
    return parseInt(config.mode2, 10) * 1000;
  }
  if (config.mode === "custom" && config.customText?.limit.mode === "time") {
    return config.customText.limit.value * 1000;
  }
  return maxWordsRoundSeconds * 1000;
}

export type StartCountdownResult =
  | {
      ok: true;
      roundId: string;
      roundSeed: string;
      quoteId?: string;
      config: RoomConfig;
      roundStartTime: number;
      endTime: number;
      durationMs: number;
      starterCount: number;
    }
  | {
      ok: false;
      code:
        | "ROOM_NOT_FOUND"
        | "INVALID_STATE"
        | "FORBIDDEN"
        | "NOT_HOST"
        | "NOT_ENOUGH_PLAYERS"
        | "PLAYERS_NOT_READY";
    };

export async function startCountdown(options: {
  roomId: string;
  uid: string;
  countdownMs: number;
  submitGraceMs: number;
  maxWordsRoundSeconds: number;
  activeRoomTtlSeconds: number;
}): Promise<StartCountdownResult> {
  const connection = requireRedis();

  const now = Date.now();
  const roundId = uuidv4();
  const roundSeed = crypto.randomBytes(16).toString("hex");

  const [
    ok,
    reason,
    starterCountRaw,
    lockedConfigJson,
    lockedQuoteId,
    lockedStartStr,
    lockedEndStr,
    lockedDurationStr,
  ] = await connection.roomStartCountdown(
    4,
    roomMetaKey(options.roomId),
    roomParticipantsKey(options.roomId),
    roomOrderKey(options.roomId),
    roomSubmissionsKey(options.roomId),
    options.uid,
    roundId,
    roundSeed,
    String(now),
    String(options.countdownMs),
    String(options.submitGraceMs),
    String(options.maxWordsRoundSeconds),
    String(options.activeRoomTtlSeconds),
  );

  if (ok === 1) {
    const config = parseJsonWithSchema(
      lockedConfigJson ?? "{}",
      RoomConfigSchema,
    );
    const quoteId = lockedQuoteId ?? "";
    return {
      ok: true,
      roundId,
      roundSeed,
      ...(quoteId !== "" ? { quoteId } : {}),
      config,
      roundStartTime: Number(
        lockedStartStr ?? String(now + options.countdownMs),
      ),
      endTime: Number(lockedEndStr ?? String(now + options.countdownMs)),
      durationMs: Number(lockedDurationStr ?? "0"),
      starterCount: starterCountRaw ?? 0,
    };
  }

  if (
    reason === "ROOM_NOT_FOUND" ||
    reason === "INVALID_STATE" ||
    reason === "NOT_HOST" ||
    reason === "NOT_ENOUGH_PLAYERS" ||
    reason === "PLAYERS_NOT_READY"
  ) {
    return { ok: false, code: reason };
  }

  if (reason === "NOT_IN_ROOM") {
    return { ok: false, code: "FORBIDDEN" };
  }

  throw new MonkeyError(500, `Failed to start room countdown: ${reason}`);
}

export type TransitionToCompetingResult =
  | { ok: true }
  | { ok: false; reason: string };

export async function transitionToCompeting(options: {
  roomId: string;
  roundId: string;
  activeRoomTtlSeconds: number;
}): Promise<TransitionToCompetingResult> {
  const connection = requireRedis();
  const [ok, reason] = await connection.roomTransitionCompeting(
    3,
    roomMetaKey(options.roomId),
    roomParticipantsKey(options.roomId),
    roomOrderKey(options.roomId),
    options.roundId,
    String(Date.now()),
    String(options.activeRoomTtlSeconds),
  );
  return ok === 1 ? { ok: true } : { ok: false, reason };
}

export type AbortCountdownResult = {
  aborted: boolean;
  reason: string;
  hostChanged: boolean;
  newHostUid: string | null;
  remaining: number;
};

export async function abortCountdown(options: {
  roomId: string;
  roundId?: string;
  emptyRoomTtlSeconds: number;
  activeRoomTtlSeconds: number;
}): Promise<AbortCountdownResult> {
  const connection = requireRedis();
  const [ok, reason, hostChangedRaw, newHostRaw, remainingRaw] =
    await connection.roomAbortCountdown(
      4,
      roomMetaKey(options.roomId),
      roomParticipantsKey(options.roomId),
      roomOrderKey(options.roomId),
      roomSubmissionsKey(options.roomId),
      options.roundId ?? "",
      String(Date.now()),
      String(options.emptyRoomTtlSeconds),
      String(options.activeRoomTtlSeconds),
    );

  return {
    aborted: ok === 1,
    reason,
    hostChanged: hostChangedRaw === 1,
    newHostUid:
      newHostRaw !== undefined && newHostRaw !== "" ? newHostRaw : null,
    remaining: remainingRaw ?? 0,
  };
}
