import { createStore } from "solid-js/store";
import {
  RoomWsErrorCode,
  ServerRoomWsMessage,
} from "@monkeytype/contracts/room-ws";
import { RoomSnapshot } from "@monkeytype/schemas/rooms";

export type RoomConnectionStatus =
  | "idle"
  | "connecting"
  | "authenticating"
  | "connected"
  | "replaced"
  | "disconnected"
  | "error";

export type RoomClientState = {
  connectionStatus: RoomConnectionStatus;
  uid: string | null;
  serverClockOffset: number;
  room: RoomSnapshot | null;
  configResetNotice: boolean;
  errorCode: RoomWsErrorCode | null;
  errorMessage: string | null;
};

const initialState: RoomClientState = {
  connectionStatus: "idle",
  uid: null,
  serverClockOffset: 0,
  room: null,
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
    configResetNotice: false,
    errorCode: null,
    errorMessage: null,
  });
}

export function clearConfigResetNotice(): void {
  setRoomState("configResetNotice", false);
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
        return {
          ...prev,
          hostUid: msg.newHostUid !== undefined ? msg.newHostUid : prev.hostUid,
          participants: prev.participants.filter((p) => p.uid !== msg.uid),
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
  if (code === 4001) {
    setRoomState({
      connectionStatus: "replaced",
      errorCode: "DUPLICATE_CONNECTION",
      errorMessage:
        reason !== ""
          ? reason
          : "This room session was replaced by another tab.",
    });
    return;
  }

  if (code === 4003) {
    if (
      roomState.connectionStatus === "error" &&
      roomState.errorCode !== null
    ) {
      return;
    }
    setRoomState({
      connectionStatus: "error",
      errorCode: "UNAUTHORIZED",
      errorMessage: reason !== "" ? reason : "Authentication failed",
    });
    return;
  }

  if (
    roomState.connectionStatus !== "error" &&
    roomState.connectionStatus !== "replaced"
  ) {
    setRoomState("connectionStatus", "disconnected");
  }
}
