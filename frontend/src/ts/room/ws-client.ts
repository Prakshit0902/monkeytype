import { envConfig } from "virtual:env-config";
import {
  ClientRoomWsMessage,
  ServerRoomWsMessageSchema,
} from "@monkeytype/contracts/room-ws";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import { getAuthToken } from "../auth/actions";
import { blurInputElement } from "../input/input-element";
import { showErrorNotification } from "../states/notifications";
import {
  getRoomState,
  handleRoomServerMessage,
  handleRoomSocketClosed,
  isFatalRoomError,
  resetRoomState,
  setRoomConnectionStatus,
  setRoomError,
  setRoomLowNetwork,
} from "../states/room";
import * as TestLogic from "../test/test-logic";
import { clearRoomTestState, setRoomRaceActive } from "./room-test-adapter";

const CLIENT_PING_INTERVAL_MS = 10_000;
const LOW_NETWORK_PING_THRESHOLD_MS = 3_000;

let activeSocket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let lowNetworkTimer: ReturnType<typeof setTimeout> | null = null;
let intentionalClose = false;
let connectionEpoch = 0;

function getWebSocketUrl(): string {
  const url = new URL(envConfig.backendUrl, window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  url.search = "";
  return url.toString();
}

function clearLowNetworkTimer(): void {
  if (lowNetworkTimer !== null) {
    clearTimeout(lowNetworkTimer);
    lowNetworkTimer = null;
  }
}

function clearPingTimer(): void {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  clearLowNetworkTimer();
}

function sendTrackedPing(): void {
  if (!sendRoomWsMessage({ type: "ping", clientTime: Date.now() })) {
    return;
  }
  clearLowNetworkTimer();
  lowNetworkTimer = setTimeout(() => {
    lowNetworkTimer = null;
    setRoomLowNetwork(true);
  }, LOW_NETWORK_PING_THRESHOLD_MS);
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

export function sendStartRace(): boolean {
  return sendRoomWsMessage({ type: "start-race" });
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
  clearRoomTestState();
  TestLogic.stop();
  blurInputElement();
  resetRoomState();
}

export function connectToRoom(roomId: string): void {
  intentionalClose = true;
  closeCurrentSocket(1000, "Reconnecting");
  clearRoomTestState();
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

    if (msg.type === "pong") {
      clearLowNetworkTimer();
      const lagMs = Math.max(0, Date.now() - msg.clientTime);
      setRoomLowNetwork(lagMs > LOW_NETWORK_PING_THRESHOLD_MS);
    } else if (msg.type === "race-countdown") {
      setRoomRaceActive(true);
    } else if (msg.type === "countdown-aborted") {
      clearRoomTestState();
      TestLogic.stop();
      blurInputElement();
    }

    handleRoomServerMessage(msg);

    if (msg.type === "race-started") {
      sendTrackedPing();
    }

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
        sendTrackedPing();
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
      const roomSnapshot = getRoomState().room;
      const inRace =
        roomSnapshot?.state === "countdown" ||
        roomSnapshot?.state === "competing";
      if (inRace) {
        setRoomRaceActive(false);
        TestLogic.stop();
        blurInputElement();
        showErrorNotification("Connection lost — forfeited round", {
          important: true,
        });
      }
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
