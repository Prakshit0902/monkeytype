import type { RoomConfig, RoomSnapshot } from "@monkeytype/schemas/rooms";

import { render } from "@solidjs/testing-library";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RegisteredRouter,
  RouterProvider,
} from "@tanstack/solid-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoomRaceView } from "../../../../src/ts/components/pages/room/RoomRaceView";
import { TestPage } from "../../../../src/ts/components/pages/test/TestPage";
import { applyConfig } from "../../../../src/ts/config/lifecycle";
import { setConfig } from "../../../../src/ts/config/setters";
import { typeText } from "../../../../src/ts/dev/typing-driver";
import {
  applyRoomTestSettings,
  clearRoomTestState,
  getActiveRoomRng,
  onRoomResult,
  setRoomRaceActive,
} from "../../../../src/ts/room/room-test-adapter";
import { setRouter } from "../../../../src/ts/router/instance";
import { getTimerText } from "../../../../src/ts/states/live-stats";
import {
  getRoomState,
  handleRoomServerMessage,
  resetRoomState,
} from "../../../../src/ts/states/room";
import { isRestartAnimating } from "../../../../src/ts/states/test";
import { resetWordsRender } from "../../../../src/ts/states/words-render";
import {
  getResultData,
  isTestActive,
  isTestFinished,
  isTestRestarting,
  liveStats,
} from "../../../../src/ts/test/engine/state";
import { getTestSettings } from "../../../../src/ts/test/engine/test-settings";
import * as TestWords from "../../../../src/ts/test/engine/test-words";
import * as WordsGenerator from "../../../../src/ts/test/words-generator";
import * as JSONData from "../../../../src/ts/utils/json-data";
import { createSeededRng } from "../../../../src/ts/utils/seeded-random";
import { cleanupTestPage } from "../../../__harness__/test-page";

async function frame(): Promise<void> {
  vi.advanceTimersToNextFrame();
  await vi.advanceTimersByTimeAsync(0);
}

async function advance(ms: number): Promise<void> {
  const step = 50;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
  }
}

function makeRoomSnapshot(config: RoomConfig): RoomSnapshot {
  return {
    roomId: "room-sync-1",
    code: "SYNC01",
    type: "private",
    state: "idle",
    creatorUid: "user-a",
    hostUid: "user-a",
    config,
    participants: [
      {
        uid: "user-a",
        name: "PlayerA",
        joinedAt: Date.now(),
        ready: true,
        status: "joined",
      },
      {
        uid: "user-b",
        name: "PlayerB",
        joinedAt: Date.now(),
        ready: true,
        status: "joined",
      },
    ],
  };
}

async function simulateSoloTestBeforeJoiningRoom(
  randomMock: () => number,
): Promise<string[]> {
  const randomSpy = vi.spyOn(Math, "random").mockImplementation(randomMock);
  await applyConfig({ mode: "words", words: 15, language: "english" });

  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/",
        staticData: { page: "test" },
        component: TestPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  setRouter(router as unknown as RegisteredRouter);
  await router.load();
  render(() => <RouterProvider router={router} />);

  for (
    let i = 0;
    i < 50 &&
    (isTestRestarting() ||
      isRestartAnimating() ||
      TestWords.words.length === 0);
    i++
  ) {
    await frame();
  }
  await frame();

  const soloWords = TestWords.words.get().map((w) => w.text);
  randomSpy.mockRestore();
  await cleanupTestPage();
  return soloWords;
}

async function mountRoomRaceViewForCountdown(options: {
  uid: string;
  config: RoomConfig;
  roundId: string;
  seed: string;
  startsInMs: number;
  durationMs: number;
}): Promise<{ container: HTMLElement }> {
  const { uid, config, roundId, seed, startsInMs, durationMs } = options;

  handleRoomServerMessage({
    type: "hello",
    uid,
    serverTime: Date.now(),
  });
  handleRoomServerMessage({
    type: "room-snapshot",
    snapshot: makeRoomSnapshot(config),
  });
  setRoomRaceActive(true);
  handleRoomServerMessage({
    type: "race-countdown",
    roundId,
    config,
    startsInMs,
    durationMs,
    seed,
  });

  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/room/$roomId",
        staticData: { page: "room" },
        component: () => {
          const state = getRoomState();
          if (state.room === null || state.activeRound === null) return null;
          return (
            <RoomRaceView
              room={state.room}
              currentUid={state.uid}
              activeRound={state.activeRound}
              lowNetwork={state.lowNetwork}
              localRaceFinished={state.localRaceFinished}
            />
          );
        },
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/room/room-sync-1"] }),
  });
  setRouter(router as unknown as RegisteredRouter);
  await router.load();
  const { container } = render(() => <RouterProvider router={router} />);

  for (let i = 0; i < 20; i++) {
    await frame();
  }

  return { container };
}

afterEach(async () => {
  await cleanupTestPage();
  clearRoomTestState();
  resetRoomState();
  TestWords.resetWords();
  resetWordsRender();
  vi.restoreAllMocks();
});

describe("RoomRaceView race word sync, clock sync, and input-lock specs", () => {
  it("generates identical seeded room words across browsers coming from different solo sessions", async () => {
    const roomConfig: RoomConfig = {
      mode: "words",
      mode2: "15",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };
    const sharedSeed = "shared-room-seed-abc";

    // Ground-truth deterministic room words expected on every browser
    applyRoomTestSettings(roomConfig, sharedSeed);
    const english = await JSONData.getLanguage("english");
    const expectedSeeded = await WordsGenerator.generateWords(
      english,
      () => true,
      createSeededRng(sharedSeed),
    );
    const expectedWords = expectedSeeded.words.map((w) => w.trimEnd());
    clearRoomTestState();

    // Browser A visited solo TestPage with RNG stream A before joining room
    const soloWordsA = await simulateSoloTestBeforeJoiningRoom(() => 0.05);
    await mountRoomRaceViewForCountdown({
      uid: "user-a",
      config: roomConfig,
      roundId: "round-1",
      seed: sharedSeed,
      startsInMs: 3_000,
      durationMs: 120_000,
    });
    const playerAWordsInRoom = TestWords.words.get().map((w) => w.text);

    // Clean teardown before simulating Browser B
    await cleanupTestPage();
    clearRoomTestState();
    resetRoomState();
    TestWords.resetWords();
    resetWordsRender();

    // Browser B visited solo TestPage with RNG stream B before joining room
    const soloWordsB = await simulateSoloTestBeforeJoiningRoom(() => 0.85);
    await mountRoomRaceViewForCountdown({
      uid: "user-b",
      config: roomConfig,
      roundId: "round-1",
      seed: sharedSeed,
      startsInMs: 3_000,
      durationMs: 120_000,
    });
    const playerBWordsInRoom = TestWords.words.get().map((w) => w.text);

    expect(soloWordsA).not.toEqual(soloWordsB);
    expect(playerAWordsInRoom).toEqual(expectedWords);
    expect(playerBWordsInRoom).toEqual(expectedWords);
    expect(playerAWordsInRoom).toEqual(playerBWordsInRoom);
  });

  it("generates and renders room words when joining a room directly without visiting TestPage first", async () => {
    const roomConfig: RoomConfig = {
      mode: "words",
      mode2: "15",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    const { container } = await mountRoomRaceViewForCountdown({
      uid: "user-a",
      config: roomConfig,
      roundId: "round-direct",
      seed: "direct-join-seed",
      startsInMs: 3_000,
      durationMs: 120_000,
    });

    expect(TestWords.words.length).toBe(15);
    expect(
      container.querySelectorAll('[data-ui-element="word"]').length,
    ).toBeGreaterThan(0);
  });

  it("syncs live test timer to remaining room time when player starts 15s late", async () => {
    const roomConfig: RoomConfig = {
      mode: "time",
      mode2: "60",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    await mountRoomRaceViewForCountdown({
      uid: "user-b",
      config: roomConfig,
      roundId: "round-timed-60",
      seed: "timed-race-seed",
      startsInMs: 3_000,
      durationMs: 60_000,
    });
    expect(getActiveRoomRng()).toBeDefined();
    expect(TestWords.words.length).toBeGreaterThan(0);

    // 3s countdown elapses -> server transitions to "competing"
    await advance(3_000);
    handleRoomServerMessage({
      type: "race-started",
      roundId: "round-timed-60",
      serverTime: Date.now(),
    });
    await frame();

    // Player B waits 15 seconds after race start (room timer now has 45s remaining)
    await advance(15_000);

    // Player B presses first key 15s into the 60s room race
    const firstChar = TestWords.words.get(0)?.text.charAt(0) ?? "a";
    await typeText(firstChar);
    await frame();

    expect(isTestActive()).toBe(true);
    expect(getTimerText()).toBe("45");
  });

  it("auto-finishes a late-starting player at the authoritative 60s room deadline", async () => {
    const roomConfig: RoomConfig = {
      mode: "time",
      mode2: "60",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    const finishedEvents: unknown[] = [];
    onRoomResult((ev) => {
      finishedEvents.push(ev);
    });

    await mountRoomRaceViewForCountdown({
      uid: "user-b",
      config: roomConfig,
      roundId: "round-timed-60-finish",
      seed: "timed-race-finish-seed",
      startsInMs: 3_000,
      durationMs: 60_000,
    });

    await advance(3_000);
    handleRoomServerMessage({
      type: "race-started",
      roundId: "round-timed-60-finish",
      serverTime: Date.now(),
    });
    await frame();

    // Player B waits 15s, then types first character
    await advance(15_000);
    const firstChar = TestWords.words.get(0)?.text.charAt(0) ?? "a";
    await typeText(firstChar);
    await frame();
    expect(isTestActive()).toBe(true);

    // Advance the remaining 45 seconds so the 60s room timer hits 0:00
    await advance(45_000);
    for (let i = 0; i < 10 && getResultData() === null; i++) {
      await frame();
    }

    expect(liveStats.seconds).toBe(45);
    expect(isTestFinished()).toBe(true);
    expect(isTestActive()).toBe(false);
    expect(getResultData()).not.toBeNull();
    expect(finishedEvents).toHaveLength(1);
    expect(getRoomState().localRaceFinished).toBe(true);
  });

  it("ends the local race cleanly when the room clock expires with zero keystrokes", async () => {
    const roomConfig: RoomConfig = {
      mode: "time",
      mode2: "15",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    await mountRoomRaceViewForCountdown({
      uid: "user-b",
      config: roomConfig,
      roundId: "round-zero-keys",
      seed: "zero-keys-seed",
      startsInMs: 1_000,
      durationMs: 15_000,
    });

    await advance(1_000);
    handleRoomServerMessage({
      type: "race-started",
      roundId: "round-zero-keys",
      serverTime: Date.now(),
    });
    await frame();

    await advance(15_100);
    await frame();

    expect(isTestActive()).toBe(false);
    expect(getRoomState().localRaceFinished).toBe(true);
  });

  it("shows Starting... when countdown hits 0 before race-started, blocks typing keys, allows modifier shortcuts, and keeps DNF badges on disconnect", async () => {
    const roomConfig: RoomConfig = {
      mode: "words",
      mode2: "15",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    const { container } = await mountRoomRaceViewForCountdown({
      uid: "user-a",
      config: roomConfig,
      roundId: "round-ui-checks",
      seed: "ui-checks-seed",
      startsInMs: 1_000,
      durationMs: 60_000,
    });

    // Normal typing key during countdown is blocked
    const typingKey = new KeyboardEvent("keydown", {
      key: "a",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(typingKey);
    expect(typingKey.defaultPrevented).toBe(true);

    // Browser shortcuts (Ctrl+R, F5) are NOT swallowed
    const ctrlR = new KeyboardEvent("keydown", {
      key: "r",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(ctrlR);
    expect(ctrlR.defaultPrevented).toBe(false);

    const f5 = new KeyboardEvent("keydown", {
      key: "F5",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(f5);
    expect(f5.defaultPrevented).toBe(false);

    // Elapse countdown without receiving race-started yet
    await advance(1_100);
    await frame();
    expect(container.textContent).toContain("Starting...");
    expect(container.textContent).not.toContain("GO!");

    // Now race-started arrives -> participant-left marks user-b DNF instead of dropping pill
    handleRoomServerMessage({
      type: "race-started",
      roundId: "round-ui-checks",
      serverTime: Date.now(),
    });
    handleRoomServerMessage({
      type: "participant-left",
      uid: "user-b",
      reason: "disconnected",
    });
    handleRoomServerMessage({
      type: "player-finished",
      uid: "user-b",
      status: "dnf",
    });
    await frame();

    const userB = getRoomState().room?.participants.find(
      (p) => p.uid === "user-b",
    );
    expect(userB?.status).toBe("dnf");
    expect(container.textContent).toContain("PlayerB");
    expect(container.textContent).toContain("dnf");
  });

  it("overrides quoteLength deterministically for non-numeric quote mode2", () => {
    setConfig("quoteLength", [-3], { nosave: true });
    applyRoomTestSettings(
      {
        mode: "quote",
        mode2: "short",
        language: "english",
        punctuation: false,
        numbers: false,
        difficulty: "normal",
        stopOnError: "off",
        maxPlayers: 4,
      },
      "quote-short-seed",
    );
    expect(getTestSettings().quoteLength).toEqual([0]);

    applyRoomTestSettings(
      {
        mode: "quote",
        mode2: "all",
        language: "english",
        punctuation: false,
        numbers: false,
        difficulty: "normal",
        stopOnError: "off",
        maxPlayers: 4,
      },
      "quote-all-seed",
    );
    expect(getTestSettings().quoteLength).toEqual([0, 1, 2, 3]);
  });
});
