import { RoomParticipant } from "@monkeytype/schemas/rooms";
import { For, JSXElement, Show } from "solid-js";

import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";

type LobbyRosterProps = {
  participants: RoomParticipant[];
  hostUid: string | null;
  currentUid: string | null;
  maxPlayers: number;
};

export function LobbyRoster(props: LobbyRosterProps): JSXElement {
  return (
    <div class="grid gap-3 rounded-lg bg-sub-alt/60 p-6">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-base font-semibold text-text">
          <Fa icon="fa-users" class="text-main" />
          <span>Players</span>
        </div>
        <span class="font-mono text-xs text-sub">
          {props.participants.length} / {props.maxPlayers}
        </span>
      </div>

      <Show
        when={props.participants.length > 0}
        fallback={
          <div class="py-4 text-center text-sm text-sub">
            Waiting for players to join...
          </div>
        }
      >
        <div class="grid gap-2">
          <For each={props.participants}>
            {(participant, index) => {
              const isHost = (): boolean => participant.uid === props.hostUid;
              const isSelf = (): boolean =>
                participant.uid === props.currentUid;

              return (
                <div
                  class={cn(
                    "flex items-center justify-between gap-3 rounded bg-bg px-4 py-3 text-sm",
                    isSelf() && "ring-1 ring-main/50",
                  )}
                  data-participant-uid={participant.uid}
                >
                  <div class="flex items-center gap-3">
                    <span class="w-6 font-mono text-xs text-sub">
                      #{index() + 1}
                    </span>
                    <span class="font-semibold text-text">
                      {participant.name}
                    </span>
                    <Show when={isSelf()}>
                      <span class="rounded bg-sub-alt px-2 py-0.5 text-xs text-sub">
                        you
                      </span>
                    </Show>
                    <Show when={isHost()}>
                      <span class="inline-flex items-center gap-1 rounded bg-main/15 px-2 py-0.5 text-xs font-medium text-main">
                        <Fa icon="fa-crown" />
                        <span>host</span>
                      </span>
                    </Show>
                  </div>

                  <span
                    class={cn(
                      "rounded px-2 py-0.5 font-mono text-xs",
                      participant.ready
                        ? "bg-main/20 text-main"
                        : "bg-sub-alt text-sub",
                    )}
                  >
                    {participant.status}
                  </span>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
