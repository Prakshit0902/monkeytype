import { RoomSnapshot } from "@monkeytype/schemas/rooms";
import { createMemo, JSXElement, Show } from "solid-js";

import { sendSetReady } from "../../../room/ws-client";
import { showNoticeNotification } from "../../../states/notifications";
import { Button } from "../../common/Button";

type LobbyControlsProps = {
  room: RoomSnapshot;
  currentUid: string | null;
};

export function LobbyControls(props: LobbyControlsProps): JSXElement {
  const currentParticipant = createMemo(() =>
    props.room.participants.find((p) => p.uid === props.currentUid),
  );

  const isHost = (): boolean =>
    props.currentUid !== null && props.room.hostUid === props.currentUid;

  const isIdle = (): boolean => props.room.state === "idle";

  const readyCount = (): number =>
    props.room.participants.filter((p) => p.ready).length;

  const canStart = (): boolean =>
    isIdle() &&
    props.room.participants.length >= 2 &&
    props.room.participants.every((p) => p.ready);

  const statusText = (): string => {
    if (!isIdle()) {
      return `Room state: ${props.room.state}`;
    }
    if (props.room.participants.length < 2) {
      return "Waiting for at least 2 players to join before starting.";
    }
    if (!canStart()) {
      return `Waiting for all players to ready up (${readyCount()}/${props.room.participants.length}).`;
    }
    return isHost()
      ? "All players are ready — you can start the race."
      : "All players are ready — waiting for host to start.";
  };

  return (
    <div class="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-sub-alt/60 p-6">
      <div class="text-sm text-sub">{statusText()}</div>

      <div class="flex flex-wrap items-center gap-3">
        <Show when={currentParticipant()}>
          {(participant) => (
            <Button
              text={participant().ready ? "Unready" : "Ready up"}
              fa={{
                icon: participant().ready ? "fa-times" : "fa-check",
              }}
              active={participant().ready}
              disabled={!isIdle()}
              onClick={() => sendSetReady(!participant().ready)}
            />
          )}
        </Show>

        <Show when={isHost()}>
          <Button
            text="Start race"
            fa={{ icon: "fa-flag-checkered" }}
            active={canStart()}
            disabled={!canStart()}
            onClick={() => {
              showNoticeNotification("Race execution unlocks in Slice 6");
            }}
          />
        </Show>
      </div>
    </div>
  );
}
