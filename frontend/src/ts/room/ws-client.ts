import { envConfig } from "virtual:env-config";
import {
  ClientRoomWsMessage,
  ServerRoomWsMessageSchema,
} from "@monkeytype/contracts/room-ws";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import { getAuthToken } from "../auth/actions";
import { showErrorNotification } from "../states/notifications";
import {
  handleRoomServerMessage,
  handleRoomSocketClosed,
  isFatalRoomError,
  resetRoomState,
  setRoomConnectionStatus,
  setRoomError,
} from "../states/room";

const CLIENT_PING_INTERVAL_MS = 15_000;

let activeSocket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let intentionalClose = false;
let connectionEpoch = 0;

function getWebSocketUrl(): string {
  const url = new URL(envConfig.backendUrl, window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  url.search = "";
  return url.toString();
}

function clearPingTimer(): void {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

export function sendRoomWsMessage(msg: ClientRoomWsMessage): boolean {
  if (activeSocket === null || activeSocket.readyState !== WebSocket.OPEN) {
    return false;
  }
  activeSocket.send(JSON.stringify(msg));
  return true;
}

export function sendUpdateConfig(config: RoomConfig): boolean {
  return sendRoomWsMessage({ type: "update-config", config });
}

export function sendSetReady(ready: boolean): boolean {
  return sendRoomWsMessage({ type: "set-ready", ready });
}

function closeCurrentSocket(code = 1000, reason = "Closing"): void {
  clearPingTimer();
  const ws = activeSocket;
  activeSocket = null;
  if (ws !== null) {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close(code, reason);
    }
  }
}

export function leaveRoomAndDisconnect(): void {
  intentionalClose = true;
  connectionEpoch += 1;
  if (activeSocket !== null && activeSocket.readyState === WebSocket.OPEN) {
    activeSocket.send(JSON.stringify({ type: "leave-room" }));
  }
  closeCurrentSocket(1000, "Left room");
  resetRoomState();
}

export function connectToRoom(roomId: string): void {
  intentionalClose = true;
  closeCurrentSocket(1000, "Reconnecting");
  resetRoomState();

  const epoch = ++connectionEpoch;
  intentionalClose = false;
  setRoomConnectionStatus("connecting");

  const ws = new WebSocket(getWebSocketUrl());
  activeSocket = ws;

  ws.addEventListener("open", () => {
    if (epoch !== connectionEpoch || activeSocket !== ws) {
      ws.close(1000, "Stale connection");
      return;
    }

    setRoomConnectionStatus("authenticating");
    void getAuthToken()
      .then((token) => {
        if (
          epoch !== connectionEpoch ||
          activeSocket !== ws ||
          ws.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        if (token === null) {
          setRoomError("UNAUTHORIZED", "Sign in required to join this room");
          ws.close(4003, "Missing auth token");
          return;
        }
        sendRoomWsMessage({ type: "auth", token });
      })
      .catch(() => {
        if (epoch === connectionEpoch && activeSocket === ws) {
          setRoomError("UNAUTHORIZED", "Failed to retrieve auth token");
          ws.close(4003, "Auth token error");
        }
      });
  });

  ws.addEventListener("message", (event) => {
    if (epoch !== connectionEpoch || activeSocket !== ws) return;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(String(event.data));
    } catch {
      return;
    }

    const parsed = ServerRoomWsMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    handleRoomServerMessage(msg);

    if (msg.type === "error") {
      if (isFatalRoomError(msg.code)) {
        intentionalClose = true;
        closeCurrentSocket(1000, msg.code);
      } else {
        showErrorNotification(msg.message);
      }
      return;
    }

    if (msg.type === "hello") {
      sendRoomWsMessage({ type: "join-room", roomId });
      clearPingTimer();
      pingTimer = setInterval(() => {
        sendRoomWsMessage({ type: "ping", clientTime: Date.now() });
      }, CLIENT_PING_INTERVAL_MS);
    }
  });

  ws.addEventListener("close", (event) => {
    if (epoch !== connectionEpoch) return;
    clearPingTimer();
    if (activeSocket === ws) {
      activeSocket = null;
    }
    if (!intentionalClose) {
      handleRoomSocketClosed(event.code, event.reason);
    }
  });

  ws.addEventListener("error", () => {
    if (epoch !== connectionEpoch || intentionalClose) return;
    setRoomError(
      "INTERNAL_ERROR",
      "Unable to connect to the room WebSocket server",
    );
  });
}
