import { zipfyRandomArrayIndex } from "../utils/misc";
import { randomElementFromArray, shuffle } from "../utils/arrays";
import {
  seededRandomElement,
  seededShuffle,
  seededZipfyRandomArrayIndex,
} from "../utils/seeded-random";

export type FunboxWordsFrequency = "normal" | "zipf";

let currentWordset: Wordset | null = null;

export class Wordset {
  words: string[];
  length: number;
  orderedIndex: number;
  shuffledIndexes: number[];
  private rng: () => number;

  constructor(words: string[], rng: () => number = Math.random) {
    this.words = words;
    this.length = this.words.length;
    this.shuffledIndexes = [];
    this.orderedIndex = 0;
    this.rng = rng;
  }

  setRng(rng: () => number): void {
    this.rng = rng;
  }

  resetIndexes(): void {
    this.orderedIndex = 0;
    this.shuffledIndexes = [];
  }

  randomWord(mode: FunboxWordsFrequency, rng: () => number = this.rng): string {
    if (rng === Math.random) {
      if (mode === "zipf") {
        return this.words[zipfyRandomArrayIndex(this.words.length)] as string;
      } else {
        return randomElementFromArray(this.words);
      }
    }

    if (mode === "zipf") {
      return this.words[
        seededZipfyRandomArrayIndex(this.words.length, rng)
      ] as string;
    }
    return seededRandomElement(this.words, rng);
  }

  shuffledWord(rng: () => number = this.rng): string {
    if (this.shuffledIndexes.length === 0) {
      this.generateShuffledIndexes(rng);
    }
    return this.words[this.shuffledIndexes.pop() as number] as string;
  }

  generateShuffledIndexes(rng: () => number = this.rng): void {
    this.shuffledIndexes = [];
    for (let i = 0; i < this.length; i++) {
      this.shuffledIndexes.push(i);
    }
    if (rng === Math.random) {
      shuffle(this.shuffledIndexes);
    } else {
      seededShuffle(this.shuffledIndexes, rng);
    }
  }

  nextWord(): string {
    if (this.orderedIndex >= this.length) {
      this.orderedIndex = 0;
    }
    return this.words[this.orderedIndex++] as string;
  }
}

export async function withWords(
  words: string[],
  rng: () => number = Math.random,
): Promise<Wordset> {
  if (currentWordset === null || words !== currentWordset.words) {
    currentWordset = new Wordset(words, rng);
  } else {
    currentWordset.setRng(rng);
  }
  currentWordset.resetIndexes();
  return currentWordset;
}
