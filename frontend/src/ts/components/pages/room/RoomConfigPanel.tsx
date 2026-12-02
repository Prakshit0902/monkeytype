import { Language } from "@monkeytype/schemas/languages";
import { CustomTextSettings } from "@monkeytype/schemas/results";
import {
  RoomConfig,
  RoomConfigSchema,
  RoomMode,
  RoomSnapshot,
} from "@monkeytype/schemas/rooms";
import { Difficulty } from "@monkeytype/schemas/shared";
import { CustomTextLimitMode, CustomTextMode } from "@monkeytype/schemas/util";
import { useQuery } from "@tanstack/solid-query";
import { createSignal, For, JSXElement, Show } from "solid-js";

import { LanguageList } from "../../../constants/languages";
import { createEffectOn } from "../../../hooks/effects";
import { getServerConfigurationQueryOptions } from "../../../queries/server-configuration";
import { sendUpdateConfig } from "../../../room/ws-client";
import { showNoticeNotification } from "../../../states/notifications";
import { clearConfigResetNotice } from "../../../states/room";
import { cn } from "../../../utils/cn";
import { Button } from "../../common/Button";
import { Fa } from "../../common/Fa";

type RoomConfigPanelProps = {
  room: RoomSnapshot;
  currentUid: string | null;
  configResetNotice: boolean;
};

const MODES: RoomMode[] = ["time", "words", "quote", "custom"];
const TIME_MODE2_OPTIONS = ["15", "30", "60", "120"] as const;
const WORDS_MODE2_OPTIONS = ["10", "25", "50", "100"] as const;
const DIFFICULTIES: Difficulty[] = ["normal", "expert", "master"];
const STOP_ON_ERROR_OPTIONS = ["off", "word", "letter"] as const;
const CUSTOM_MODES: CustomTextMode[] = ["repeat", "random", "shuffle"];
const CUSTOM_LIMIT_MODES: CustomTextLimitMode[] = ["word", "time", "section"];

const DEFAULT_CUSTOM_TEXT: CustomTextSettings = {
  text: ["the", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog"],
  mode: "repeat",
  pipeDelimiter: false,
  limit: {
    mode: "word",
    value: 9,
  },
};

export function RoomConfigPanel(props: RoomConfigPanelProps): JSXElement {
  const serverConfig = useQuery(() => getServerConfigurationQueryOptions());
  const maxAllowedPlayers = (): number =>
    serverConfig.data?.rooms?.maxPlayersPerRoom ?? 10;

  const isHost = (): boolean =>
    props.currentUid !== null && props.room.hostUid === props.currentUid;
  const canEdit = (): boolean => isHost() && props.room.state === "idle";

  const [quoteIdInput, setQuoteIdInput] = createSignal("1");
  const [customTextInput, setCustomTextInput] = createSignal(
    DEFAULT_CUSTOM_TEXT.text.join(
      DEFAULT_CUSTOM_TEXT.pipeDelimiter ? "|" : " ",
    ),
  );
  const [customMode, setCustomMode] = createSignal<CustomTextMode>(
    DEFAULT_CUSTOM_TEXT.mode,
  );
  const [customPipeDelimiter, setCustomPipeDelimiter] = createSignal<boolean>(
    DEFAULT_CUSTOM_TEXT.pipeDelimiter,
  );
  const [customLimitMode, setCustomLimitMode] =
    createSignal<CustomTextLimitMode>(DEFAULT_CUSTOM_TEXT.limit.mode);
  const [customLimitValue, setCustomLimitValue] = createSignal<number>(
    DEFAULT_CUSTOM_TEXT.limit.value,
  );

  createEffectOn(
    () => props.room.config,
    (cfg, prev) => {
      if (
        cfg.mode === "quote" &&
        (prev?.mode !== "quote" || prev.mode2 !== cfg.mode2)
      ) {
        setQuoteIdInput(cfg.mode2);
      }
      if (
        cfg.customText !== undefined &&
        JSON.stringify(prev?.customText) !== JSON.stringify(cfg.customText)
      ) {
        setCustomTextInput(
          cfg.customText.text.join(cfg.customText.pipeDelimiter ? "|" : " "),
        );
        setCustomMode(cfg.customText.mode);
        setCustomPipeDelimiter(cfg.customText.pipeDelimiter);
        setCustomLimitMode(cfg.customText.limit.mode);
        setCustomLimitValue(cfg.customText.limit.value);
      }
    },
  );

  const emitConfigUpdate = (nextConfig: RoomConfig): void => {
    if (!canEdit()) return;
    const parsed = RoomConfigSchema.safeParse(nextConfig);
    if (!parsed.success) {
      showNoticeNotification(
        parsed.error.issues[0]?.message ?? "Invalid room configuration",
      );
      return;
    }
    sendUpdateConfig(parsed.data);
  };

  const buildCustomTextFromInputs = (): CustomTextSettings | null => {
    const delimiter = customPipeDelimiter() ? "|" : /\s+/;
    const words = customTextInput()
      .trim()
      .split(delimiter)
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
    if (words.length === 0) {
      showNoticeNotification("Custom text must contain at least one word");
      return null;
    }
    const limitVal = Math.floor(customLimitValue());
    if (!Number.isFinite(limitVal) || limitVal <= 0) {
      showNoticeNotification("Custom text limit must be a positive number");
      return null;
    }
    return {
      text: words,
      mode: customMode(),
      pipeDelimiter: customPipeDelimiter(),
      limit: {
        mode: customLimitMode(),
        value: limitVal,
      },
    };
  };

  const handleModeChange = (nextMode: RoomMode): void => {
    if (!canEdit() || props.room.config.mode === nextMode) return;
    if (nextMode === "time") {
      emitConfigUpdate({
        ...props.room.config,
        mode: "time",
        mode2: "60",
        customText: undefined,
      });
      return;
    }
    if (nextMode === "words") {
      emitConfigUpdate({
        ...props.room.config,
        mode: "words",
        mode2: "50",
        customText: undefined,
      });
      return;
    }
    if (nextMode === "quote") {
      const qId = /^\d+$/.test(quoteIdInput().trim())
        ? quoteIdInput().trim()
        : "1";
      emitConfigUpdate({
        ...props.room.config,
        mode: "quote",
        mode2: qId,
        customText: undefined,
      });
      return;
    }
    const customText =
      props.room.config.customText ??
      buildCustomTextFromInputs() ??
      DEFAULT_CUSTOM_TEXT;
    emitConfigUpdate({
      ...props.room.config,
      mode: "custom",
      mode2: "custom",
      customText,
    });
  };

  const playerOptions = (): number[] => {
    const cap = Math.min(20, Math.max(2, maxAllowedPlayers()));
    return [2, 3, 4, 5, 8, 10, 15, 20].filter((n) => n <= cap);
  };

  return (
    <div class="grid gap-4 rounded-lg bg-sub-alt/60 p-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-base font-semibold text-text">
          <Fa icon="fa-cog" class="text-main" />
          <span>Room Settings</span>
        </div>
        <Show
          when={canEdit()}
          fallback={
            <span class="text-xs text-sub">
              {isHost()
                ? "Locked while race is active"
                : "Host controls room settings"}
            </span>
          }
        >
          <span class="text-xs text-main">Editing as host</span>
        </Show>
      </div>

      <Show when={props.configResetNotice}>
        <div class="flex items-center justify-between gap-2 rounded bg-main/15 px-3 py-2 text-xs text-main">
          <span>Settings updated — ready statuses were reset.</span>
          <Button
            variant="text"
            text="Dismiss"
            class="px-1 py-0 text-xs"
            onClick={clearConfigResetNotice}
          />
        </div>
      </Show>

      <div class="grid gap-4 md:grid-cols-2">
        <div class="grid gap-1.5">
          <span class="text-xs text-sub">Mode</span>
          <div class="grid grid-cols-4 gap-2">
            <For each={MODES}>
              {(mode) => (
                <Button
                  text={mode}
                  active={props.room.config.mode === mode}
                  disabled={!canEdit()}
                  onClick={() => handleModeChange(mode)}
                />
              )}
            </For>
          </div>
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs text-sub">
            {props.room.config.mode === "time"
              ? "Duration (seconds)"
              : props.room.config.mode === "words"
                ? "Word count"
                : props.room.config.mode === "quote"
                  ? "Quote ID"
                  : "Custom text limit"}
          </span>

          <Show when={props.room.config.mode === "time"}>
            <div class="grid grid-cols-4 gap-2">
              <For each={TIME_MODE2_OPTIONS}>
                {(sec) => (
                  <Button
                    text={sec}
                    active={props.room.config.mode2 === sec}
                    disabled={!canEdit()}
                    onClick={() =>
                      emitConfigUpdate({ ...props.room.config, mode2: sec })
                    }
                  />
                )}
              </For>
            </div>
          </Show>

          <Show when={props.room.config.mode === "words"}>
            <div class="grid grid-cols-4 gap-2">
              <For each={WORDS_MODE2_OPTIONS}>
                {(count) => (
                  <Button
                    text={count}
                    active={props.room.config.mode2 === count}
                    disabled={!canEdit()}
                    onClick={() =>
                      emitConfigUpdate({ ...props.room.config, mode2: count })
                    }
                  />
                )}
              </For>
            </div>
          </Show>

          <Show when={props.room.config.mode === "quote"}>
            <div class="flex gap-2">
              <input
                type="text"
                class="w-full rounded bg-bg px-3 py-1.5 font-mono text-sm text-text ring-1 ring-sub-alt focus:ring-main focus:outline-none disabled:opacity-50"
                disabled={!canEdit()}
                value={quoteIdInput()}
                onInput={(e) => setQuoteIdInput(e.currentTarget.value)}
              />
              <Show when={canEdit()}>
                <Button
                  text="Apply"
                  onClick={() => {
                    const id = quoteIdInput().trim();
                    if (!/^\d+$/.test(id) || parseInt(id, 10) <= 0) {
                      showNoticeNotification(
                        "Quote ID must be a positive number",
                      );
                      return;
                    }
                    emitConfigUpdate({
                      ...props.room.config,
                      mode: "quote",
                      mode2: id,
                    });
                  }}
                />
              </Show>
            </div>
          </Show>

          <Show when={props.room.config.mode === "custom"}>
            <div class="text-sm text-text">
              {props.room.config.customText?.limit.value ?? 0}{" "}
              {props.room.config.customText?.limit.mode ?? "word"} (
              {props.room.config.customText?.mode ?? "repeat"})
            </div>
          </Show>
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs text-sub">Language</span>
          <select
            class="w-full rounded bg-bg px-3 py-2 text-sm text-text ring-1 ring-sub-alt focus:ring-main focus:outline-none disabled:opacity-50"
            disabled={!canEdit()}
            value={props.room.config.language}
            onChange={(e) => {
              const nextLanguage = e.currentTarget.value as Language;
              e.currentTarget.value = props.room.config.language;
              emitConfigUpdate({
                ...props.room.config,
                language: nextLanguage,
              });
            }}
          >
            <For each={LanguageList}>
              {(lang) => (
                <option
                  value={lang}
                  selected={lang === props.room.config.language}
                >
                  {lang}
                </option>
              )}
            </For>
          </select>
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs text-sub">Modifiers</span>
          <div class="grid grid-cols-2 gap-2">
            <Button
              text="punctuation"
              active={props.room.config.punctuation}
              disabled={!canEdit()}
              onClick={() =>
                emitConfigUpdate({
                  ...props.room.config,
                  punctuation: !props.room.config.punctuation,
                })
              }
            />
            <Button
              text="numbers"
              active={props.room.config.numbers}
              disabled={!canEdit()}
              onClick={() =>
                emitConfigUpdate({
                  ...props.room.config,
                  numbers: !props.room.config.numbers,
                })
              }
            />
          </div>
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs text-sub">Difficulty</span>
          <div class="grid grid-cols-3 gap-2">
            <For each={DIFFICULTIES}>
              {(difficulty) => (
                <Button
                  text={difficulty}
                  active={props.room.config.difficulty === difficulty}
                  disabled={!canEdit()}
                  onClick={() =>
                    emitConfigUpdate({ ...props.room.config, difficulty })
                  }
                />
              )}
            </For>
          </div>
        </div>

        <div class="grid gap-1.5">
          <span class="text-xs text-sub">Stop on error</span>
          <div class="grid grid-cols-3 gap-2">
            <For each={STOP_ON_ERROR_OPTIONS}>
              {(stopOnError) => (
                <Button
                  text={stopOnError}
                  active={props.room.config.stopOnError === stopOnError}
                  disabled={!canEdit()}
                  onClick={() =>
                    emitConfigUpdate({ ...props.room.config, stopOnError })
                  }
                />
              )}
            </For>
          </div>
        </div>

        <div class="grid gap-1.5 md:col-span-2">
          <span class="text-xs text-sub">Max players</span>
          <div class="flex flex-wrap gap-2">
            <For each={playerOptions()}>
              {(count) => (
                <Button
                  text={String(count)}
                  active={props.room.config.maxPlayers === count}
                  disabled={
                    !canEdit() || count < props.room.participants.length
                  }
                  onClick={() =>
                    emitConfigUpdate({
                      ...props.room.config,
                      maxPlayers: count,
                    })
                  }
                />
              )}
            </For>
          </div>
        </div>
      </div>

      <Show when={props.room.config.mode === "custom"}>
        <div class="grid gap-3 rounded bg-bg/60 p-4">
          <span class="text-xs font-medium text-sub">Custom text settings</span>
          <textarea
            class={cn(
              "min-h-20 w-full rounded bg-bg p-3 text-sm text-text ring-1 ring-sub-alt focus:ring-main focus:outline-none disabled:opacity-50",
            )}
            disabled={!canEdit()}
            value={customTextInput()}
            onInput={(e) => setCustomTextInput(e.currentTarget.value)}
          ></textarea>
          <div class="grid gap-3 sm:grid-cols-3">
            <div class="grid gap-1">
              <span class="text-xs text-sub">Order</span>
              <div class="flex flex-wrap gap-1">
                <For each={CUSTOM_MODES}>
                  {(m) => (
                    <Button
                      text={m}
                      active={customMode() === m}
                      disabled={!canEdit()}
                      onClick={() => setCustomMode(m)}
                    />
                  )}
                </For>
              </div>
            </div>
            <div class="grid gap-1">
              <span class="text-xs text-sub">Limit type</span>
              <div class="flex flex-wrap gap-1">
                <For each={CUSTOM_LIMIT_MODES}>
                  {(lm) => (
                    <Button
                      text={lm}
                      active={customLimitMode() === lm}
                      disabled={!canEdit()}
                      onClick={() => setCustomLimitMode(lm)}
                    />
                  )}
                </For>
              </div>
            </div>
            <div class="grid gap-1">
              <span class="text-xs text-sub">Limit value</span>
              <div class="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  class="w-full rounded bg-bg px-3 py-1.5 text-sm text-text ring-1 ring-sub-alt focus:ring-main focus:outline-none disabled:opacity-50"
                  disabled={!canEdit()}
                  value={customLimitValue()}
                  onInput={(e) =>
                    setCustomLimitValue(Number(e.currentTarget.value))
                  }
                />
                <Button
                  text="|"
                  active={customPipeDelimiter()}
                  disabled={!canEdit()}
                  onClick={() => setCustomPipeDelimiter((prev) => !prev)}
                />
              </div>
            </div>
          </div>
          <Show when={canEdit()}>
            <div>
              <Button
                text="Apply custom text"
                onClick={() => {
                  const customText = buildCustomTextFromInputs();
                  if (customText === null) return;
                  emitConfigUpdate({
                    ...props.room.config,
                    mode: "custom",
                    mode2: "custom",
                    customText,
                  });
                }}
              />
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
