import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { LanguageObject } from "@monkeytype/schemas/languages";
import { QuoteData } from "@monkeytype/schemas/quotes";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import { buildLanguageQuotes } from "../../src/ts/constants/quotes";
import { setConfig } from "../../src/ts/config/setters";
import { getConfig } from "../../src/ts/config/store";
import { resetConfig } from "../../src/ts/config/lifecycle";
import {
  applyRoomTestSettings,
  clearRoomTestState,
  getActiveRoomRng,
  isRoomRaceActive,
  onRoomResult,
  setRoomRaceActive,
} from "../../src/ts/room/room-test-adapter";
import {
  getTestSettings,
  takeTestSettings,
} from "../../src/ts/test/engine/test-settings";
import { EVENT_LOG_VERSION } from "../../src/ts/test/engine/events/types";
import type { ResultData } from "../../src/ts/test/engine/result-data";
import * as WordsGenerator from "../../src/ts/test/words-generator";
import * as TestLogic from "../../src/ts/test/test-logic";
import * as TodayTracker from "../../src/ts/test/today-tracker";
import * as ResultPb from "../../src/ts/test/result-pb";
import * as ResultsCollection from "../../src/ts/collections/results";
import * as Arrays from "../../src/ts/utils/arrays";
import * as SeededRandom from "../../src/ts/utils/seeded-random";
import * as FunboxActive from "../../src/ts/test/funbox/active";
import * as Engine from "../../src/ts/test/engine/commands";
import * as TestWords from "../../src/ts/test/engine/test-words";
import * as JSONData from "../../src/ts/utils/json-data";
import { markTestPageMounted } from "../../src/ts/test/test-page-bridge";
import {
  CompletedResult,
  isTestInitFailed,
  setRestartAnimating,
  setTestInitFailed,
} from "../../src/ts/states/test";
import Ape from "../../src/ts/ape";

const SAMPLE_QUOTES: QuoteData = {
  language: "english",
  groups: [
    [0, 100],
    [101, 300],
    [301, 600],
    [601, 9999],
  ],
  quotes: [
    {
      id: 42,
      text: "The quick brown fox jumps over the lazy dog while coding.",
      source: "Test Quote 42",
      length: 57,
    },
    {
      id: 99,
      text: "Deterministic word streams ensure every racer types identically.",
      source: "Test Quote 99",
      length: 64,
    },
  ],
};

vi.mock("../../src/ts/constants/quotes", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/ts/constants/quotes")>();
  return {
    ...actual,
    getLanguageQuotes: vi.fn(async () => buildLanguageQuotes(SAMPLE_QUOTES)),
  };
});

const ENGLISH_LANGUAGE: LanguageObject = {
  name: "english",
  words: [
    "the",
    "be",
    "of",
    "and",
    "to",
    "in",
    "it",
    "you",
    "that",
    "he",
    "was",
    "for",
    "on",
    "are",
    "with",
    "as",
    "they",
    "at",
    "have",
    "this",
    "from",
    "can",
    "will",
    "would",
    "there",
    "could",
    "should",
    "must",
    "did",
    "does",
    "she",
    "we",
    "had",
    "has",
    "going",
    "time",
    "person",
    "year",
    "way",
    "day",
    "thing",
    "man",
    "world",
    "life",
    "hand",
    "part",
    "child",
    "eye",
    "woman",
    "place",
    "work",
    "week",
    "case",
    "point",
    "company",
    "number",
    "group",
    "problem",
    "fact",
  ],
};

function makeCustomConfig(text: string[]): RoomConfig {
  return {
    mode: "custom",
    mode2: "custom",
    language: "english",
    punctuation: true,
    numbers: true,
    difficulty: "normal",
    stopOnError: "off",
    maxPlayers: 4,
    customText: {
      text,
      mode: "shuffle",
      limit: { mode: "word", value: 30 },
      pipeDelimiter: false,
    },
  };
}

async function generateRoomWordsWithExtensions(
  roomConfig: RoomConfig,
  roundSeed: string,
  totalWordsTarget: number,
  quoteId?: number,
): Promise<string[]> {
  applyRoomTestSettings(roomConfig, roundSeed, quoteId);
  const rng = getActiveRoomRng();
  const initial = await WordsGenerator.generateWords(
    ENGLISH_LANGUAGE,
    () => true,
    rng,
  );
  const words = [...initial.words];

  while (words.length < totalWordsTarget) {
    const prev = words[words.length - 1]?.trimEnd();
    const prev2 = words[words.length - 2]?.trimEnd();
    const next = await WordsGenerator.getNextWord(
      words.length,
      totalWordsTarget,
      prev,
      prev2,
      () => true,
      rng,
    );
    words.push(next.word);
  }

  return words;
}

describe("room word sync and test engine adapter", () => {
  beforeEach(async () => {
    localStorage.clear();
    clearRoomTestState();
    await resetConfig();
  });

  afterEach(() => {
    clearRoomTestState();
    vi.restoreAllMocks();
  });

  it("produces identical word sequences across two runs with the same roundSeed in time mode (200+ words with punctuation and numbers)", async () => {
    const timeConfig: RoomConfig = {
      mode: "time",
      mode2: "30",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 5,
    };

    const run1 = await generateRoomWordsWithExtensions(
      timeConfig,
      "round-seed-alpha-123",
      220,
    );
    const run2 = await generateRoomWordsWithExtensions(
      timeConfig,
      "round-seed-alpha-123",
      220,
    );

    expect(run1).toHaveLength(220);
    expect(run1).toEqual(run2);
    expect(run1.some((w) => /\d/.test(w))).toBe(true);
    expect(run1.some((w) => /[.,!?;:'"()-]/.test(w))).toBe(true);
  });

  it("produces identical word sequences for words, quote, and custom modes with punctuation and numbers enabled", async () => {
    const wordsConfig: RoomConfig = {
      mode: "words",
      mode2: "80",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "expert",
      stopOnError: "word",
      maxPlayers: 4,
    };

    applyRoomTestSettings(wordsConfig, "seed-words-80");
    const wordsRun1 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    applyRoomTestSettings(wordsConfig, "seed-words-80");
    const wordsRun2 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    expect(wordsRun1.words).toHaveLength(80);
    expect(wordsRun1.words).toEqual(wordsRun2.words);

    const quoteConfig: RoomConfig = {
      mode: "quote",
      mode2: "42",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    applyRoomTestSettings(quoteConfig, "seed-quote-42", 42);
    const quoteRun1 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    applyRoomTestSettings(quoteConfig, "seed-quote-42", 42);
    const quoteRun2 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    expect(quoteRun1.words.length).toBeGreaterThan(5);
    expect(quoteRun1.words).toEqual(quoteRun2.words);

    const customConfig = makeCustomConfig([
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "zeta",
      "eta",
      "theta",
      "iota",
      "kappa",
    ]);

    applyRoomTestSettings(customConfig, "seed-custom-30");
    const customRun1 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    applyRoomTestSettings(customConfig, "seed-custom-30");
    const customRun2 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    expect(customRun1.words).toHaveLength(30);
    expect(customRun1.words).toEqual(customRun2.words);
  });

  it("produces different word sequences for different roundSeed values", async () => {
    const wordsConfig: RoomConfig = {
      mode: "words",
      mode2: "50",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 2,
    };

    applyRoomTestSettings(wordsConfig, "seed-one");
    const run1 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );

    applyRoomTestSettings(wordsConfig, "seed-two");
    const run2 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );

    expect(run1.words).not.toEqual(run2.words);
  });

  it("preserves personal Config and keeps solo Math.random generation intact", async () => {
    setConfig("theme", "carbon", { nosave: true });
    setConfig("blindMode", true, { nosave: true });
    setConfig("language", "english_1k", { nosave: true });
    setConfig("mode", "words", { nosave: true });
    setConfig("words", 15, { nosave: true });
    setConfig("punctuation", false, { nosave: true });
    setConfig("numbers", false, { nosave: true });
    setConfig("difficulty", "normal", { nosave: true });
    setConfig("stopOnError", "off", { nosave: true });

    const roomConfig: RoomConfig = {
      mode: "time",
      mode2: "45",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "master",
      stopOnError: "word",
      maxPlayers: 6,
    };

    applyRoomTestSettings(roomConfig, "room-override-seed");

    expect(getTestSettings()).toMatchObject({
      mode: "time",
      time: 45,
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "master",
      stopOnError: "word",
      funbox: [],
      lazyMode: false,
      britishEnglish: false,
    });

    // Even after takeTestSettings (called by test-logic init), room overrides stay locked
    takeTestSettings({
      text: ["personal"],
      mode: "repeat",
      limit: { mode: "word", value: 1 },
      pipeDelimiter: false,
    });
    expect(getTestSettings().mode).toBe("time");
    expect(getTestSettings().time).toBe(45);
    expect(getTestSettings().language).toBe("english");

    // Personal Config remains untouched
    expect(getConfig.theme).toBe("carbon");
    expect(getConfig.blindMode).toBe(true);
    expect(getConfig.language).toBe("english_1k");
    expect(getConfig.mode).toBe("words");
    expect(getConfig.words).toBe(15);
    expect(getConfig.punctuation).toBe(false);
    expect(getConfig.numbers).toBe(false);
    expect(getConfig.difficulty).toBe("normal");
    expect(getConfig.stopOnError).toBe("off");

    clearRoomTestState();
    expect(getActiveRoomRng()).toBeUndefined();
    takeTestSettings({
      text: ["personal"],
      mode: "repeat",
      limit: { mode: "word", value: 1 },
      pipeDelimiter: false,
    });

    const randomElementSpy = vi.spyOn(Arrays, "randomElementFromArray");
    const soloWords1 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
    );
    expect(soloWords1.words).toHaveLength(15);
    expect(randomElementSpy).toHaveBeenCalled();

    setConfig("punctuation", true, { nosave: true });
    takeTestSettings({
      text: ["personal"],
      mode: "repeat",
      limit: { mode: "word", value: 1 },
      pipeDelimiter: false,
    });
    const randomSpy = vi.spyOn(Math, "random");
    const soloWords2 = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
    );
    expect(soloWords2.words).toHaveLength(15);
    expect(randomSpy).toHaveBeenCalled();
  });

  it("blocks restartTest and onRestartButtonClick while isRoomRaceActive() is true", async () => {
    const preventDefault = vi.fn();
    setRoomRaceActive(true);
    expect(isRoomRaceActive()).toBe(true);

    await TestLogic.restartTest({
      event: { preventDefault } as unknown as KeyboardEvent,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    expect(() => TestLogic.onRestartButtonClick()).not.toThrow();
  });

  it("suppresses solo result persistence/PB updates and forwards CompletedEvent to room handler during an active room race", () => {
    const addResultSpy = vi.spyOn(Ape.results, "add");
    const saveLocalSpy = vi.spyOn(ResultsCollection, "saveLocalResult");
    const todaySpy = vi.spyOn(TodayTracker, "addSeconds");
    const updateCrownSpy = vi.spyOn(ResultPb, "updateCrown");

    const received: unknown[] = [];
    onRoomResult((result) => {
      received.push(result);
    });
    setRoomRaceActive(true);

    const completedEvent: CompletedResult = {
      wpm: 112.5,
      rawWpm: 118,
      charStats: [150, 2, 0, 0],
      charTotal: 152,
      acc: 98.5,
      language: "english",
      testDuration: 15,
      lastKeyToEnd: 20,
      startToFirstKey: 120,
      afkDuration: 0,
      tags: [],
      punctuation: false,
      numbers: false,
      lazyMode: false,
      timestamp: Date.now(),
      mode: "words",
      mode2: "25",
      bailedOut: false,
      funbox: [],
      difficulty: "normal",
      blindMode: false,
      stopOnLetter: false,
      restartCount: 0,
      incompleteTests: [],
      incompleteTestSeconds: 0,
      consistency: 85,
      wpmConsistency: 88,
      keyConsistency: 90,
      chartData: {
        wpm: [110, 112.5],
        burst: [115, 120],
        err: [0, 1],
      },
      keySpacing: [80, 90],
      keyDuration: [60, 70],
      keyOverlap: 0,
    };

    const resultData: ResultData = {
      completedEvent,
      malformed: false,
      check: "ok",
      afkDetected: false,
      end: { type: "completed" },
      eventLog: {
        version: EVENT_LOG_VERSION,
        events: [],
        context: {
          targetWords: ["the", "quick"],
          mode: "words",
          mode2: "25",
          bailedOut: false,
          hasKorean: false,
        },
      },
    };

    TestLogic.__testing.onResult(resultData);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(completedEvent);
    expect(addResultSpy).not.toHaveBeenCalled();
    expect(saveLocalSpy).not.toHaveBeenCalled();
    expect(todaySpy).not.toHaveBeenCalled();
    expect(updateCrownSpy).not.toHaveBeenCalled();
  });

  it("isolates personal funbox and fail thresholds from room words and settings", async () => {
    setConfig("funbox", ["58008", "nospace"], { nosave: true });
    setConfig("minWpm", "custom", { nosave: true });
    setConfig("minWpmCustomSpeed", 120, { nosave: true });
    setConfig("minAcc", "custom", { nosave: true });
    setConfig("minAccCustom", 99, { nosave: true });
    setConfig("minBurst", "flex", { nosave: true });
    setConfig("strictSpace", true, { nosave: true });

    const roomConfig: RoomConfig = {
      mode: "words",
      mode2: "10",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    applyRoomTestSettings(roomConfig, "funbox-isolation-seed");

    expect(FunboxActive.getActiveFunboxNames()).toEqual([]);
    expect(getTestSettings()).toMatchObject({
      funbox: [],
      minWpm: "off",
      minAcc: "off",
      minBurst: "off",
      strictSpace: false,
    });

    const roomWords = await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    expect(roomWords.words).toHaveLength(10);
    // nospace funbox would strip trailing spaces, 58008 would convert words to digits
    expect(roomWords.words.slice(0, -1).every((w) => w.endsWith(" "))).toBe(
      true,
    );
    expect(roomWords.hasNumbers).toBe(false);

    expect(getConfig.funbox).toEqual(["58008", "nospace"]);
    expect(getConfig.minWpm).toBe("custom");
    expect(getConfig.minAcc).toBe("custom");
    expect(getConfig.minBurst).toBe("flex");
    expect(getConfig.strictSpace).toBe(true);
  });

  it("does not mutate personal Config on room quote generation errors", async () => {
    setConfig("quoteLength", [1], { nosave: true });
    setConfig("mode", "words", { nosave: true });

    const missingQuoteConfig: RoomConfig = {
      mode: "quote",
      mode2: "999999",
      language: "english",
      punctuation: false,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    applyRoomTestSettings(missingQuoteConfig, "missing-quote-seed", 999999);

    await expect(
      WordsGenerator.generateWords(
        ENGLISH_LANGUAGE,
        () => true,
        getActiveRoomRng(),
      ),
    ).rejects.toThrow("Quote 999999 does not exist");

    expect(getConfig.mode).toBe("words");
    expect(getConfig.quoteLength).toEqual([1]);
  });

  it("restores Math.random in getNextWord and clears reactive overrides immediately on clearRoomTestState()", async () => {
    setConfig("numbers", true, { nosave: true });

    const quoteConfig: RoomConfig = {
      mode: "quote",
      mode2: "42",
      language: "english",
      punctuation: true,
      numbers: false,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    applyRoomTestSettings(quoteConfig, "round-1-seed", 42);
    await WordsGenerator.generateWords(
      ENGLISH_LANGUAGE,
      () => true,
      getActiveRoomRng(),
    );
    expect(getTestSettings().selectedQuoteId).toBe(42);
    expect(getTestSettings().quoteLength).toEqual([-2]);

    // Switching to another mode immediately rebuilds from clean snapshot without stale quoteLength
    const wordsConfig: RoomConfig = {
      mode: "words",
      mode2: "25",
      language: "english",
      punctuation: false,
      numbers: true,
      difficulty: "expert",
      stopOnError: "off",
      maxPlayers: 4,
    };
    applyRoomTestSettings(wordsConfig, "round-2-seed");
    expect(getTestSettings().mode).toBe("words");
    expect(getTestSettings().words).toBe(25);
    expect(getTestSettings().quoteLength).toEqual(getConfig.quoteLength);

    // Clear resets activeRng in WordsGenerator immediately for direct getNextWord calls
    clearRoomTestState();
    expect(getTestSettings().mode).toBe(getConfig.mode);

    const randomSpy = vi.spyOn(Math, "random");
    const seededElementSpy = vi.spyOn(SeededRandom, "seededRandomElement");
    const seededNumbersSpy = vi.spyOn(SeededRandom, "seededGetNumbers");
    await WordsGenerator.getNextWord(0, 25, "", "");
    expect(seededElementSpy).not.toHaveBeenCalled();
    expect(seededNumbersSpy).not.toHaveBeenCalled();
    expect(randomSpy).toHaveBeenCalled();
  });

  it("awaits word generation in startRoomRaceTest() even when restarting/animating while keeping manual restarts blocked", async () => {
    const mountController = new AbortController();
    markTestPageMounted(mountController.signal);
    const requestRestartSpy = vi.spyOn(Engine, "requestRestart");

    let resolveLang!: (lang: LanguageObject) => void;
    const deferredLang = new Promise<LanguageObject>((resolve) => {
      resolveLang = resolve;
    });
    vi.spyOn(JSONData, "getLanguage").mockImplementation(
      async () => await deferredLang,
    );

    const roomConfig: RoomConfig = {
      mode: "words",
      mode2: "25",
      language: "english",
      punctuation: true,
      numbers: true,
      difficulty: "normal",
      stopOnError: "off",
      maxPlayers: 4,
    };

    try {
      applyRoomTestSettings(roomConfig, "start-room-race-seed");
      const expected = await WordsGenerator.generateWords(
        ENGLISH_LANGUAGE,
        () => true,
        getActiveRoomRng(),
      );

      // Re-apply seed so startRoomRaceTest generates from the exact start of the PRNG stream
      applyRoomTestSettings(roomConfig, "start-room-race-seed");
      setRoomRaceActive(true);

      // Simulate an in-flight solo restart & fade animation
      Engine.requestRestart({ withSameWordset: true });
      setRestartAnimating(true);
      requestRestartSpy.mockClear();

      // Manual restarts remain blocked
      await TestLogic.restartTest();
      TestLogic.onRestartButtonClick();
      TestLogic.repeatTest();
      expect(requestRestartSpy).not.toHaveBeenCalled();

      let settled = false;
      const startPromise = (async (): Promise<void> => {
        await TestLogic.startRoomRaceTest();
        settled = true;
      })();

      // startRoomRaceTest must stay pending while getLanguage is unresolved
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(TestWords.words.length).toBe(0);

      resolveLang(ENGLISH_LANGUAGE);
      await startPromise;

      expect(settled).toBe(true);
      expect(isRoomRaceActive()).toBe(true);
      expect(TestWords.words.length).toBe(25);
      const expectedEngineWords = expected.words.map((w, i) =>
        i === expected.words.length - 1 ? w.trimEnd() : w,
      );
      expect(
        Array.from(
          { length: TestWords.words.length },
          (_, i) => TestWords.words.get(i)?.textWithCommit,
        ),
      ).toEqual(expectedEngineWords);
    } finally {
      setRestartAnimating(false);
      mountController.abort();
    }
  });

  it("caps permanent room init failures cleanly without infinite recursion or personal config mutation", async () => {
    const mountController = new AbortController();
    markTestPageMounted(mountController.signal);
    setTestInitFailed(false);
    setConfig("quoteLength", [0], { nosave: true });
    setConfig("mode", "time", { nosave: true });

    vi.spyOn(JSONData, "getLanguage").mockRejectedValue(
      new Error("network down"),
    );

    try {
      applyRoomTestSettings(
        {
          mode: "words",
          mode2: "25",
          language: "english",
          punctuation: false,
          numbers: false,
          difficulty: "normal",
          stopOnError: "off",
          maxPlayers: 4,
        },
        "failing-init-seed",
      );
      setRoomRaceActive(true);

      await TestLogic.startRoomRaceTest();

      expect(isTestInitFailed()).toBe(true);
      expect(JSONData.getLanguage).toHaveBeenCalledTimes(3);
      expect(getConfig.mode).toBe("time");
      expect(getConfig.quoteLength).toEqual([0]);
    } finally {
      setTestInitFailed(false);
      mountController.abort();
    }
  });
});
