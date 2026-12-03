import { RoomSnapshot } from "@monkeytype/schemas/rooms";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  JSXElement,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";

import { getConfig } from "../../../config/store";
import { blurInputElement } from "../../../input/input-element";
import {
  applyRoomTestSettings,
  onRoomResult,
  setRoomRaceActive,
} from "../../../room/room-test-adapter";
import { listenForModifierKeys } from "../../../states/modifiers";
import { listenForMonkeyKeys } from "../../../states/monkey";
import { ActiveRoundState, setLocalRaceFinished } from "../../../states/room";
import {
  isTestInitFailed,
  isWordsWrapperHidden,
  setFocusMode,
  setRestartAnimating,
  setTestFadedOut,
  setWordsInputPosition,
} from "../../../states/test";
import { replaceWords, resetWordsRender } from "../../../states/words-render";
import {
  getActiveWordIndex,
  getTestId,
  isTestActive,
  isTestFinished,
} from "../../../test/engine/state";
import * as TestWords from "../../../test/engine/test-words";
import {
  finish,
  leaveTestPage,
  startRoomRaceTest,
} from "../../../test/test-logic";
import { markTestPageMounted } from "../../../test/test-page-bridge";
import { cn } from "../../../utils/cn";
import { Fa } from "../../common/Fa";
import { CapsWarning } from "../test/CapsWarning";
import { CompositionDisplay } from "../test/CompositionDisplay";
import { focusWordsEvent } from "../test/focus-words";
import { LiveStatsMini } from "../test/live-stats/LiveStatsMini";
import { LiveStatsTextTop } from "../test/live-stats/LiveStatsTextTop";
import { Monkey } from "../test/Monkey";
import { OutOfFocusWarning } from "../test/OutOfFocusWarning";
import { TestInitFailed } from "../test/TestInitFailed";
import { TestKeymap } from "../test/TestKeymap";
import { Words, wordsModeClasses } from "../test/Words";
import { WordsInput } from "../test/WordsInput";

type RoomRaceViewProps = {
  room: RoomSnapshot;
  currentUid: string | null;
  activeRound: ActiveRoundState;
  lowNetwork: boolean;
  localRaceFinished: boolean;
};

function formatDurationSeconds(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function RoomRaceView(props: RoomRaceViewProps): JSXElement {
  let wordsWrapperRef: HTMLDivElement | undefined;

  const [nowMs, setNowMs] = createSignal(Date.now());
  const [finishedStats, setFinishedStats] = createSignal<{
    wpm: number;
    acc: number;
  } | null>(null);

  const activeRound = (): ActiveRoundState | undefined => props.activeRound;

  const isCountdown = (): boolean => props.room?.state === "countdown";
  const isCompeting = (): boolean => props.room?.state === "competing";
  const isInputLocked = (): boolean =>
    !isCompeting() || props.localRaceFinished;

  const countdownRemainingMs = createMemo(() => {
    const round = activeRound();
    if (round === undefined) return 0;
    return Math.max(0, round.countdownEndsAtMs - nowMs());
  });

  const countdownSeconds = createMemo(() =>
    Math.max(0, Math.ceil(countdownRemainingMs() / 1000)),
  );

  const raceRemainingMs = createMemo(() => {
    const round = activeRound();
    if (round === undefined) return 0;
    const baseStartMs = round.startedAtMs ?? round.countdownEndsAtMs;
    const fallbackEndMs = baseStartMs + round.durationMs;
    const endAt = round.raceEndAtMs ?? fallbackEndMs;
    return Math.max(0, endAt - nowMs());
  });

  const initRoundWords = (round: ActiveRoundState): void => {
    applyRoomTestSettings(
      round.config,
      round.seed ?? round.roundId,
      round.quoteId,
    );
    setRoomRaceActive(true);
    setFinishedStats(null);
    setRestartAnimating(false);
    setTestFadedOut(false);
    void startRoomRaceTest();
  };

  onMount(() => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const { signal } = controller;

    const ticker = setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    onCleanup(() => clearInterval(ticker));

    markTestPageMounted(signal);
    listenForModifierKeys(signal);
    listenForMonkeyKeys(signal);

    const unregisterResult = onRoomResult((completedEvent) => {
      setFinishedStats({
        wpm: Math.round(completedEvent.wpm),
        acc: Math.round(completedEvent.acc),
      });
      setLocalRaceFinished(true);
      setRoomRaceActive(false);
      blurInputElement();
    });
    onCleanup(unregisterResult);

    const blockLockedInput = (event: Event): void => {
      if (!isInputLocked()) return;
      if (
        event instanceof KeyboardEvent &&
        (event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          /^F\d{1,2}$/.test(event.key))
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.id !== "wordsInput" &&
        target.closest("button, a, input, select, textarea") !== null
      ) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      blurInputElement();
    };

    document.addEventListener("keydown", blockLockedInput, {
      capture: true,
      signal,
    });
    document.addEventListener("beforeinput", blockLockedInput, {
      capture: true,
      signal,
    });

    const round = untrack(activeRound);
    if (round !== undefined) {
      initRoundWords(round);
    }
  });

  onCleanup(() => {
    leaveTestPage();
    resetWordsRender();
    blurInputElement();
  });

  createEffect(
    on(
      () => activeRound()?.roundId,
      (roundId, prevRoundId) => {
        if (
          prevRoundId === undefined ||
          roundId === undefined ||
          roundId === prevRoundId
        ) {
          return;
        }
        const round = untrack(activeRound);
        if (round !== undefined) {
          initRoundWords(round);
        }
      },
    ),
  );

  createEffect(
    on(
      getTestId,
      () => {
        queueMicrotask(() => {
          setWordsInputPosition((pos) => ({ ...pos, left: 0 }));
          setFocusMode(false);
          setRestartAnimating(false);
          setTestFadedOut(false);
          replaceWords(TestWords.words.get(), {
            activeWordIndex: getActiveWordIndex(),
            zen: false,
          });
          if (!untrack(isInputLocked)) {
            focusWordsEvent.dispatch({ force: true });
          } else {
            blurInputElement();
          }
        });
      },
      { defer: true },
    ),
  );

  createEffect(
    on(isInputLocked, (locked) => {
      if (locked) {
        blurInputElement();
      } else {
        focusWordsEvent.dispatch({ force: true });
      }
    }),
  );

  createEffect(
    on(
      () =>
        [
          props.room?.state,
          activeRound()?.roundId,
          activeRound()?.raceEndAtMs,
        ] as const,
      ([state, _roundId, endAtMs]) => {
        if (
          state !== "competing" ||
          endAtMs === null ||
          endAtMs === undefined
        ) {
          return;
        }
        // Leave a small margin past exact second boundaries so TestTimer's final
        // tick updates liveStats.seconds and calls finish() cleanly first.
        const delayMs = Math.max(0, endAtMs - Date.now()) + 50;
        const cutoffTimer = setTimeout(() => {
          if (props.localRaceFinished || isTestFinished()) {
            return;
          }
          if (isTestActive()) {
            finish();
          } else {
            setLocalRaceFinished(true);
            setRoomRaceActive(false);
            blurInputElement();
          }
        }, delayMs);
        onCleanup(() => clearTimeout(cutoffTimer));
      },
    ),
  );

  const isFullWidth = (): boolean =>
    getConfig.maxLineWidth === 0 || getConfig.tapeMode !== "off";

  return (
    <div class="grid gap-4">
      <div class="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-sub-alt/70 px-6 py-4">
        <div class="flex flex-wrap items-center gap-3 text-sm text-sub">
          <span class="rounded bg-bg px-2.5 py-1 font-mono text-xs text-text">
            {activeRound()?.config.mode} {activeRound()?.config.mode2}
          </span>
          <span>
            Language:{" "}
            <strong class="text-text">{activeRound()?.config.language}</strong>
          </span>
          <Show when={isCountdown()}>
            <span class="text-main">Get ready — starting soon</span>
          </Show>
          <Show when={isCompeting() && !props.localRaceFinished}>
            <span class="text-main">Race in progress (restarts locked)</span>
          </Show>
        </div>

        <div class="flex items-center gap-2 font-mono text-lg font-semibold text-main">
          <Fa icon="fa-clock" />
          <Show
            when={isCountdown()}
            fallback={<span>{formatDurationSeconds(raceRemainingMs())}</span>}
          >
            <span>
              {countdownSeconds() > 0
                ? `Starts in ${countdownSeconds()}s`
                : "Starting..."}
            </span>
          </Show>
        </div>
      </div>

      <Show when={props.lowNetwork}>
        <div
          class="flex items-center gap-2 rounded-lg bg-error/15 px-4 py-2.5 text-sm text-error"
          role="status"
        >
          <Fa icon="fa-exclamation-triangle" />
          <span>
            Low network connection detected — race timer continues
            uninterrupted.
          </span>
        </div>
      </Show>

      <div class="flex flex-wrap items-center gap-2 rounded-lg bg-sub-alt/40 px-4 py-3 text-xs">
        <For each={props.room?.participants ?? []}>
          {(participant) => (
            <span
              class={cn(
                "flex items-center gap-1.5 rounded px-2.5 py-1",
                participant.status === "finished"
                  ? "bg-main/20 text-main"
                  : participant.status === "dnf"
                    ? "bg-error/20 text-error"
                    : "bg-bg text-text",
              )}
            >
              <span>{participant.name}</span>
              <Show when={participant.uid === props.currentUid}>
                <span class="text-sub">(you)</span>
              </Show>
              <span class="font-mono uppercase opacity-80">
                {participant.status}
              </span>
            </span>
          )}
        </For>
      </div>

      <Show
        when={props.localRaceFinished}
        fallback={
          <div class="relative rounded-lg bg-sub-alt/25 px-4 py-6">
            <Show when={isCountdown()}>
              <div
                class="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-lg bg-bg/75 backdrop-blur-[2px]"
                data-ui-element="roomCountdownOverlay"
              >
                <div class="text-xs tracking-wider text-sub uppercase">
                  Race starting in
                </div>
                <div class="font-mono text-6xl font-bold text-main">
                  {countdownSeconds() > 0 ? countdownSeconds() : "Starting..."}
                </div>
              </div>
            </Show>

            <div
              id="typingTest"
              class={cn("content-grid", {
                content: getConfig.maxLineWidth === 0,
                "full-width-padding": getConfig.maxLineWidth !== 0,
                hidden: isTestInitFailed(),
              })}
              style={{
                "max-width": isFullWidth()
                  ? "100%"
                  : `${getConfig.maxLineWidth}ch`,
                "font-size": `${getConfig.fontSize}rem`,
              }}
            >
              <div>
                <CapsWarning />
              </div>
              <div>
                <LiveStatsTextTop />
              </div>
              <div class="full-width">
                <LiveStatsMini />
              </div>
              <div
                id="wordsWrapper"
                data-ui-element="wordsWrapper"
                ref={(el) => (wordsWrapperRef = el)}
                class={cn("content-grid full-width", wordsModeClasses(), {
                  hidden: isWordsWrapperHidden(),
                  "pointer-events-none": isInputLocked(),
                })}
                translate="no"
                onClick={() => {
                  if (!isInputLocked()) {
                    focusWordsEvent.dispatch({ force: false });
                  }
                }}
              >
                <WordsInput />
                <div class="contents">
                  <OutOfFocusWarning />
                </div>
                <Words wordsWrapperRef={() => wordsWrapperRef} />
              </div>
              <div>
                <CompositionDisplay />
              </div>
              <div>
                <TestKeymap />
              </div>
              <div>
                <Monkey />
              </div>
            </div>

            <Show when={isTestInitFailed()}>
              <TestInitFailed />
            </Show>
          </div>
        }
      >
        <div class="grid gap-3 rounded-lg bg-sub-alt/60 p-8 text-center">
          <div class="flex items-center justify-center gap-2 text-xl font-semibold text-main">
            <Fa icon="fa-flag-checkered" />
            <span>You finished!</span>
          </div>
          <Show when={finishedStats()}>
            {(stats) => (
              <div class="font-mono text-sm text-text">
                {stats().wpm} WPM · {stats().acc}% Accuracy
              </div>
            )}
          </Show>
          <p class="text-sm text-sub">
            Waiting for remaining racers or server cutoff to finalize the round.
          </p>
        </div>
      </Show>
    </div>
  );
}
