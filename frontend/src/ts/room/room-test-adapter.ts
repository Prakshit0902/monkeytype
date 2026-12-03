import { CompletedEvent } from "@monkeytype/schemas/results";
import { QuoteLengthConfig } from "@monkeytype/schemas/configs";
import { RoomConfig } from "@monkeytype/schemas/rooms";
import {
  setRoomRaceEndAtMs,
  setRoomTestSettingsOverrides,
  TestSettings,
} from "../test/engine/test-settings";
import { setRoomFunboxOverride } from "../test/funbox/active";
import { clear as clearFunboxes } from "../test/funbox/funbox";
import { resetActiveRng } from "../test/words-generator";
import { createSeededRng } from "../utils/seeded-random";

export type RoomResultHandler = (result: CompletedEvent) => void;

let roomRaceActive = false;
let activeRoomRng: (() => number) | undefined = undefined;
const roomResultHandlers = new Set<RoomResultHandler>();

/**
 * Applies room-locked test settings transiently onto TestSettings without
 * mutating the user's personal Config store or persistence, and initializes
 * the deterministic seeded PRNG stream for the round.
 */
export function applyRoomTestSettings(
  roomConfig: RoomConfig,
  roundSeed: string | number,
  quoteId?: number | string,
): void {
  const overrides: Partial<TestSettings> = {
    mode: roomConfig.mode,
    language: roomConfig.language,
    punctuation: roomConfig.punctuation,
    numbers: roomConfig.numbers,
    difficulty: roomConfig.difficulty,
    stopOnError: roomConfig.stopOnError,
    funbox: [],
    lazyMode: false,
    britishEnglish: false,
    minWpm: "off",
    minAcc: "off",
    minBurst: "off",
    strictSpace: false,
    customPolyglot: [],
  };

  if (roomConfig.mode === "words") {
    overrides.words = parseInt(roomConfig.mode2, 10);
  } else if (roomConfig.mode === "time") {
    overrides.time = parseInt(roomConfig.mode2, 10);
  } else if (roomConfig.mode === "custom" && roomConfig.customText) {
    overrides.customText = structuredClone(roomConfig.customText);
  } else if (roomConfig.mode === "quote") {
    const resolvedQuoteId =
      quoteId !== undefined
        ? typeof quoteId === "number"
          ? quoteId
          : parseInt(quoteId, 10)
        : /^\d+$/.test(roomConfig.mode2)
          ? parseInt(roomConfig.mode2, 10)
          : undefined;

    if (resolvedQuoteId !== undefined && Number.isFinite(resolvedQuoteId)) {
      overrides.quoteLength = [-2];
      overrides.selectedQuoteId = resolvedQuoteId;
    } else {
      const quoteLengthMap: Record<string, QuoteLengthConfig> = {
        all: [0, 1, 2, 3],
        short: [0],
        medium: [1],
        long: [2],
        thicc: [3],
      };
      overrides.quoteLength = quoteLengthMap[roomConfig.mode2] ?? [0, 1, 2, 3];
    }
  }

  activeRoomRng = createSeededRng(roundSeed);
  setRoomRaceEndAtMs(null);
  setRoomFunboxOverride([]);
  setRoomTestSettingsOverrides(overrides);
  void clearFunboxes();
}

/**
 * Marks whether a room race is actively running (`countdown` or `competing`).
 */
export function setRoomRaceActive(active: boolean): void {
  roomRaceActive = active;
}

/**
 * Returns true when an active room race (`countdown` or `competing`) is running.
 */
export function isRoomRaceActive(): boolean {
  return roomRaceActive;
}

/**
 * Returns the active seeded RNG stream for the current room round, if set.
 */
export function getActiveRoomRng(): (() => number) | undefined {
  return activeRoomRng;
}

/**
 * Registers a callback that receives CompletedEvent results during an active
 * room race instead of submitting to solo Ape/local PB endpoints.
 */
export function onRoomResult(handler: RoomResultHandler | null): () => void {
  if (handler === null) {
    roomResultHandlers.clear();
    return () => undefined;
  }
  roomResultHandlers.add(handler);
  return () => {
    roomResultHandlers.delete(handler);
  };
}

/**
 * Forwards a finished race result to all registered room submission handlers.
 */
export function emitRoomResult(result: CompletedEvent): void {
  for (const handler of [...roomResultHandlers]) {
    handler(result);
  }
}

/**
 * Clears transient room test settings, active race state, seeded RNG, and result handlers.
 */
export function clearRoomTestState(): void {
  roomRaceActive = false;
  activeRoomRng = undefined;
  roomResultHandlers.clear();
  resetActiveRng();
  setRoomFunboxOverride(null);
  setRoomTestSettingsOverrides(null);
}
