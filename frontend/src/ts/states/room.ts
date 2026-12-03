import { createStore } from "solid-js/store";
import {
  RoomWsErrorCode,
  ServerRoomWsMessage,
} from "@monkeytype/contracts/room-ws";
import { RoomConfig, RoomSnapshot } from "@monkeytype/schemas/rooms";
import { setRoomRaceEndAtMs } from "../test/engine/test-settings";

export type RoomConnectionStatus =
  | "idle"
  | "connecting"
  | "authenticating"
  | "connected"
  | "replaced"
  | "disconnected"
  | "error";

export type ActiveRoundState = {
  roundId: string;
  config: RoomConfig;
  startsInMs: number;
  durationMs: number;
  seed?: string;
  quoteId?: string;
  words?: string[];
  receivedAtMs: number;
  countdownEndsAtMs: number;
  startedAtMs: number | null;
  raceEndAtMs: number | null;
};

export type RoomClientState = {
  connectionStatus: RoomConnectionStatus;
  uid: string | null;
  serverClockOffset: number;
  room: RoomSnapshot | null;
  activeRound: ActiveRoundState | null;
  lowNetwork: boolean;
  localRaceFinished: boolean;
  forfeitedNotice: string | null;
  countdownAbortedReason: string | null;
  configResetNotice: boolean;
  errorCode: RoomWsErrorCode | null;
  errorMessage: string | null;
};

const initialState: RoomClientState = {
  connectionStatus: "idle",
  uid: null,
  serverClockOffset: 0,
  room: null,
  activeRound: null,
  lowNetwork: false,
  localRaceFinished: false,
  forfeitedNotice: null,
  countdownAbortedReason: null,
  configResetNotice: false,
  errorCode: null,
  errorMessage: null,
};

const [roomState, setRoomState] = createStore<RoomClientState>({
  ...initialState,
});

export function getRoomState(): RoomClientState {
  return roomState;
}

export function resetRoomState(): void {
  setRoomState({
    connectionStatus: "idle",
    uid: null,
    serverClockOffset: 0,
    room: null,
    activeRound: null,
    lowNetwork: false,
    localRaceFinished: false,
    forfeitedNotice: null,
    countdownAbortedReason: null,
    configResetNotice: false,
    errorCode: null,
    errorMessage: null,
  });
}

export function clearConfigResetNotice(): void {
  setRoomState("configResetNotice", false);
}

export function clearCountdownAbortedReason(): void {
  setRoomState("countdownAbortedReason", null);
}

export function setRoomLowNetwork(lowNetwork: boolean): void {
  setRoomState("lowNetwork", lowNetwork);
}

export function setLocalRaceFinished(finished: boolean): void {
  setRoomState("localRaceFinished", finished);
}

export function setRoomConnectionStatus(status: RoomConnectionStatus): void {
  setRoomState("connectionStatus", status);
}

export function setRoomError(
  code: RoomWsErrorCode | null,
  message: string,
  status: RoomConnectionStatus = "error",
): void {
  setRoomState({
    connectionStatus: status,
    errorCode: code,
    errorMessage: message,
  });
}

export function isFatalRoomError(code: RoomWsErrorCode): boolean {
  return (
    code === "ROOM_NOT_FOUND" ||
    code === "ROOM_ALREADY_STARTED" ||
    code === "ROOM_FULL" ||
    code === "ALREADY_IN_ANOTHER_ROOM" ||
    code === "UNAUTHORIZED" ||
    code === "FORBIDDEN"
  );
}

/**
 * Returns true when typing input may start a test inside `/room/:roomId`.
 */
export function canStartRoomRaceInput(): boolean {
  return (
    roomState.room?.state === "competing" &&
    roomState.forfeitedNotice === null &&
    roomState.connectionStatus === "connected" &&
    !roomState.localRaceFinished
  );
}

export function handleRoomServerMessage(msg: ServerRoomWsMessage): void {
  switch (msg.type) {
    case "hello":
      setRoomState({
        uid: msg.uid,
        serverClockOffset: msg.serverTime - Date.now(),
      });
      return;

    case "pong": {
      const rtt = Math.max(0, Date.now() - msg.clientTime);
      const estimatedServerNow = msg.serverTime + rtt / 2;
      setRoomState("serverClockOffset", estimatedServerNow - Date.now());
      return;
    }

    case "room-snapshot":
      setRoomState({
        connectionStatus: "connected",
        room: msg.snapshot,
        activeRound: null,
        lowNetwork: false,
        localRaceFinished: false,
        forfeitedNotice: null,
        countdownAbortedReason: null,
        configResetNotice: false,
        errorCode: null,
        errorMessage: null,
      });
      return;

    case "participant-joined":
      setRoomState("room", "participants", (prev) => {
        if (prev === undefined) return [];
        const existingIdx = prev.findIndex(
          (p) => p.uid === msg.participant.uid,
        );
        if (existingIdx >= 0) {
          return prev.map((p, i) => (i === existingIdx ? msg.participant : p));
        }
        return [...prev, msg.participant];
      });
      return;

    case "participant-left":
      if (roomState.room === null) return;
      setRoomState("room", (prev) => {
        if (prev === null) return null;
        const nextParticipants =
          prev.state === "competing"
            ? prev.participants.map((p) =>
                p.uid === msg.uid ? { ...p, status: "dnf" as const } : p,
              )
            : prev.participants.filter((p) => p.uid !== msg.uid);
        return {
          ...prev,
          hostUid: msg.newHostUid !== undefined ? msg.newHostUid : prev.hostUid,
          participants: nextParticipants,
        };
      });
      return;

    case "host-changed":
      if (roomState.room === null) return;
      setRoomState("room", "hostUid", msg.hostUid);
      return;

    case "config-updated":
      if (roomState.room === null) return;
      setRoomState({
        configResetNotice:
          msg.resetReady && roomState.room.participants.some((p) => p.ready),
        room: {
          ...roomState.room,
          config: msg.config,
          participants: msg.resetReady
            ? roomState.room.participants.map((p) => ({
                ...p,
                ready: false,
                status: "joined",
              }))
            : roomState.room.participants,
        },
      });
      return;

    case "participant-ready":
      if (roomState.room === null) return;
      setRoomState({
        ...(msg.uid === roomState.uid ? { configResetNotice: false } : {}),
        room: {
          ...roomState.room,
          participants: roomState.room.participants.map((p) =>
            p.uid === msg.uid
              ? {
                  ...p,
                  ready: msg.ready,
                  status: msg.ready ? "ready" : "joined",
                }
              : p,
          ),
        },
      });
      return;

    case "race-countdown": {
      if (roomState.room === null) return;
      const now = Date.now();
      setRoomState({
        countdownAbortedReason: null,
        forfeitedNotice: null,
        localRaceFinished: false,
        activeRound: {
          roundId: msg.roundId,
          config: msg.config,
          startsInMs: msg.startsInMs,
          durationMs: msg.durationMs,
          seed: msg.seed,
          quoteId: msg.quoteId,
          words: msg.words,
          receivedAtMs: now,
          countdownEndsAtMs: now + msg.startsInMs,
          startedAtMs: null,
          raceEndAtMs: null,
        },
        room: {
          ...roomState.room,
          state: "countdown",
          config: msg.config,
          participants: roomState.room.participants.map((p) => ({
            ...p,
            status: "competing",
          })),
        },
      });
      return;
    }

    case "countdown-aborted":
      if (roomState.room === null) return;
      setRoomRaceEndAtMs(null);
      setRoomState({
        activeRound: null,
        localRaceFinished: false,
        countdownAbortedReason: msg.reason,
        room: {
          ...roomState.room,
          state: "idle",
          participants: roomState.room.participants.map((p) => ({
            ...p,
            ready: false,
            status: "joined",
          })),
        },
      });
      return;

    case "race-started": {
      if (roomState.room === null) return;
      const startedAtMs = msg.serverTime - roomState.serverClockOffset;
      setRoomState("room", "state", "competing");
      const currentRound = roomState.activeRound;
      if (currentRound !== null && currentRound.roundId === msg.roundId) {
        const raceEndAtMs = startedAtMs + currentRound.durationMs;
        setRoomState("activeRound", {
          startedAtMs,
          raceEndAtMs,
        });
        const isTimedRound =
          currentRound.config.mode === "time" ||
          (currentRound.config.mode === "custom" &&
            currentRound.config.customText?.limit.mode === "time");
        setRoomRaceEndAtMs(isTimedRound ? raceEndAtMs : null);
      }
      return;
    }

    case "player-finished":
      if (roomState.room === null) return;
      setRoomState("room", "participants", (prev) =>
        prev.map((p) => (p.uid === msg.uid ? { ...p, status: msg.status } : p)),
      );
      return;

    case "error": {
      const fatal = isFatalRoomError(msg.code);

      setRoomState({
        errorCode: msg.code,
        errorMessage: msg.message,
        ...(fatal ? { connectionStatus: "error" as const } : {}),
      });
      return;
    }

    default:
      return;
  }
}

export function handleRoomSocketClosed(code: number, reason: string): void {
  const wasInRace =
    roomState.room?.state === "countdown" ||
    roomState.room?.state === "competing";

  const forfeitNotice = wasInRace ? "Connection lost — forfeited round" : null;

  if (code === 4001) {
    setRoomState({
      connectionStatus: "replaced",
      errorCode: "DUPLICATE_CONNECTION",
      errorMessage:
        reason !== ""
          ? reason
          : "This room session was replaced by another tab.",
      ...(forfeitNotice !== null ? { forfeitedNotice: forfeitNotice } : {}),
    });
    return;
  }

  if (code === 4003) {
    if (
      roomState.connectionStatus === "error" &&
      roomState.errorCode !== null
    ) {
      if (forfeitNotice !== null) {
        setRoomState("forfeitedNotice", forfeitNotice);
      }
      return;
    }
    setRoomState({
      connectionStatus: "error",
      errorCode: "UNAUTHORIZED",
      errorMessage: reason !== "" ? reason : "Authentication failed",
      ...(forfeitNotice !== null ? { forfeitedNotice: forfeitNotice } : {}),
    });
    return;
  }

  if (
    roomState.connectionStatus !== "error" &&
    roomState.connectionStatus !== "replaced"
  ) {
    setRoomState({
      connectionStatus: "disconnected",
      ...(forfeitNotice !== null ? { forfeitedNotice: forfeitNotice } : {}),
    });
  } else if (forfeitNotice !== null) {
    setRoomState("forfeitedNotice", forfeitNotice);
  }
}
