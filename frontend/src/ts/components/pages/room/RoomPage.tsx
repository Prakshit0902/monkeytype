import { useParams } from "@tanstack/solid-router";
import { createMemo, JSXElement, onCleanup, onMount, Show } from "solid-js";

import { createEffectOn } from "../../../hooks/effects";
import { clearRoomTestState } from "../../../room/room-test-adapter";
import { connectToRoom, leaveRoomAndDisconnect } from "../../../room/ws-client";
import { navigate } from "../../../router/navigate";
import {
  showErrorNotification,
  showSuccessNotification,
} from "../../../states/notifications";
import {
  clearCountdownAbortedReason,
  getRoomState,
} from "../../../states/room";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";
import {
  ROOM_PREVIEW_LEGACY_PREFIX,
  ROOM_PREVIEW_STORAGE_KEY,
  RoomPreviewCache,
  RoomPreviewCacheSchema,
} from "../../modals/RoomEntryModal";
import { LobbyControls } from "./LobbyControls";
import { LobbyRoster } from "./LobbyRoster";
import { RoomConfigPanel } from "./RoomConfigPanel";
import { RoomRaceView } from "./RoomRaceView";

function readPreviewFromKey(
  storageKey: string,
  expectedRoomId: string,
): RoomPreviewCache | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw === null) return null;

    const parsed = RoomPreviewCacheSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      sessionStorage.removeItem(storageKey);
      return null;
    }

    const preview = parsed.data;
    if (preview.expiresAt !== undefined && preview.expiresAt <= Date.now()) {
      sessionStorage.removeItem(storageKey);
      return null;
    }

    if (preview.roomId !== expectedRoomId) {
      return null;
    }

    return preview;
  } catch {
    sessionStorage.removeItem(storageKey);
    return null;
  }
}

function readRoomPreview(roomId: string): RoomPreviewCache | null {
  return (
    readPreviewFromKey(ROOM_PREVIEW_STORAGE_KEY, roomId) ??
    readPreviewFromKey(`${ROOM_PREVIEW_LEGACY_PREFIX}${roomId}`, roomId)
  );
}

export function RoomPage(): JSXElement {
  const params = useParams({ strict: false });
  const roomId = () => params().roomId ?? "";
  const preview = createMemo(() => {
    const id = roomId();
    return id !== "" ? readRoomPreview(id) : null;
  });
  const roomState = getRoomState();
  const inviteUrl = () => `${window.location.origin}/room/${roomId()}`;

  const activeConfig = () => roomState.room?.config ?? preview()?.config;
  const activeCode = () => roomState.room?.code ?? preview()?.code;

  onMount(() => {
    const id = roomId();
    if (id !== "") {
      connectToRoom(id);
    }
  });

  createEffectOn(
    roomId,
    (id) => {
      if (id !== "") {
        connectToRoom(id);
      }
    },
    { defer: true },
  );

  onCleanup(() => {
    clearRoomTestState();
    leaveRoomAndDisconnect();
  });

  const copyText = (value: string, label: string): void => {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        showSuccessNotification(`${label} copied to clipboard`);
      })
      .catch((error: unknown) => {
        showErrorNotification(`Failed to copy ${label.toLowerCase()}`, {
          error,
        });
      });
  };

  const handleLeaveRoom = (): void => {
    clearRoomTestState();
    leaveRoomAndDisconnect();
    void navigate({ to: "/" });
  };

  const errorBanner = (): { title: string; detail: string } | null => {
    if (roomState.forfeitedNotice !== null) {
      return {
        title: "Round forfeited",
        detail: roomState.forfeitedNotice,
      };
    }

    if (roomState.connectionStatus === "replaced") {
      return {
        title: "Session replaced",
        detail:
          roomState.errorMessage ??
          "You opened this room in another tab or window.",
      };
    }

    if (roomState.connectionStatus === "disconnected") {
      return {
        title: "Disconnected from room",
        detail: "Your WebSocket connection closed unexpectedly.",
      };
    }

    if (roomState.connectionStatus !== "error") {
      return null;
    }

    switch (roomState.errorCode) {
      case "ROOM_NOT_FOUND":
        return {
          title: "Room not found",
          detail: "This room does not exist or has expired.",
        };
      case "ROOM_ALREADY_STARTED":
        return {
          title: "Race already in progress",
          detail: "You cannot join a room after the race has started.",
        };
      case "ROOM_FULL":
        return {
          title: "Room is full",
          detail: "This room has reached its maximum player capacity.",
        };
      case "ALREADY_IN_ANOTHER_ROOM":
        return {
          title: "Already in another room",
          detail: "Leave your other active room before joining this one.",
        };
      default:
        return {
          title: "Unable to join room",
          detail: roomState.errorMessage ?? "Connection failed.",
        };
    }
  };

  return (
    <div class="content-grid grid gap-6">
      <div class="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-sub-alt p-6">
        <div class="grid gap-1">
          <div class="flex items-center gap-2 text-2xl font-semibold text-text">
            <Fa icon="fa-flag-checkered" class="text-main" />
            <span>Competitive Room</span>
          </div>
          <div class="font-mono text-xs text-sub">ID: {roomId()}</div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={activeCode()}>
            {(code) => (
              <Button
                text={`Code: ${code()}`}
                fa={{ icon: "fa-copy" }}
                onClick={() => copyText(code(), "Invite code")}
              />
            )}
          </Show>
          <Button
            text="Copy invite link"
            fa={{ icon: "fa-copy" }}
            onClick={() => copyText(inviteUrl(), "Invite link")}
          />
          <Button
            text="Leave room"
            danger={true}
            fa={{ icon: "fa-sign-out-alt" }}
            onClick={handleLeaveRoom}
          />
        </div>
      </div>

      <Show when={errorBanner() === null && activeConfig()}>
        {(config) => (
          <div class="flex flex-wrap items-center gap-4 rounded-lg bg-sub-alt/60 px-6 py-4 text-sm text-sub">
            <span>
              Mode:{" "}
              <strong class="text-text">
                {config().mode} {config().mode2}
              </strong>
            </span>
            <span>
              Language: <strong class="text-text">{config().language}</strong>
            </span>
            <span>
              Max players:{" "}
              <strong class="text-text">{config().maxPlayers}</strong>
            </span>
            <Show when={roomState.connectionStatus === "connected"}>
              <span class="ml-auto flex items-center gap-1.5 text-xs text-main">
                <Fa icon="fa-plug" />
                <span>Connected</span>
              </span>
            </Show>
          </div>
        )}
      </Show>

      <Show
        when={errorBanner()}
        fallback={
          <Show
            when={roomState.connectionStatus === "connected" && roomState.room}
            fallback={
              <div class="flex items-center justify-center gap-3 rounded-lg bg-sub-alt/40 p-10 text-sub">
                <Fa icon="fa-circle-notch" spin={true} class="text-main" />
                <span>
                  {roomState.connectionStatus === "authenticating"
                    ? "Authenticating..."
                    : "Connecting to room..."}
                </span>
              </div>
            }
          >
            {(room) => (
              <Show
                when={
                  (room().state === "countdown" ||
                    room().state === "competing") &&
                  roomState.activeRound !== null
                }
                fallback={
                  <div class="grid gap-6">
                    <Show when={roomState.countdownAbortedReason}>
                      {(reason) => (
                        <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-error/15 px-5 py-3 text-sm text-error">
                          <div class="flex items-center gap-2">
                            <Fa icon="fa-exclamation-triangle" />
                            <span>Countdown aborted: {reason()}</span>
                          </div>
                          <Button
                            text="Dismiss"
                            variant="text"
                            onClick={clearCountdownAbortedReason}
                          />
                        </div>
                      )}
                    </Show>
                    <RoomConfigPanel
                      room={room()}
                      currentUid={roomState.uid}
                      configResetNotice={roomState.configResetNotice}
                    />
                    <LobbyRoster
                      participants={room().participants}
                      hostUid={room().hostUid}
                      currentUid={roomState.uid}
                      maxPlayers={room().config.maxPlayers}
                    />
                    <LobbyControls room={room()} currentUid={roomState.uid} />
                  </div>
                }
              >
                <Show when={roomState.activeRound}>
                  {(activeRound) => (
                    <RoomRaceView
                      room={room()}
                      currentUid={roomState.uid}
                      activeRound={activeRound()}
                      lowNetwork={roomState.lowNetwork}
                      localRaceFinished={roomState.localRaceFinished}
                    />
                  )}
                </Show>
              </Show>
            )}
          </Show>
        }
      >
        {(err) => (
          <div class="grid gap-4 rounded-lg bg-sub-alt/60 p-8 text-center">
            <div class="flex items-center justify-center gap-2 text-lg font-semibold text-error">
              <Fa icon="fa-exclamation-triangle" />
              <span>{err().title}</span>
            </div>
            <p class="text-sm text-sub">{err().detail}</p>
            <div class="flex justify-center gap-3">
              <Show
                when={
                  (roomState.connectionStatus === "replaced" ||
                    roomState.connectionStatus === "disconnected") &&
                  roomState.forfeitedNotice === null
                }
              >
                <Button
                  text="Reconnect"
                  active={true}
                  onClick={() => connectToRoom(roomId())}
                />
              </Show>
              <Button text="Back to home" to="/" />
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
