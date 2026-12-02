/**
 * Hashes a string or number seed into a deterministic 32-bit unsigned integer
 * using FNV-1a mixing.
 */
export function hashSeedToUint32(seed: string | number): number {
  const input = String(seed);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Creates a deterministic pseudo-random number generator (mulberry32) returning
 * values uniformly distributed in [0, 1).
 */
export function createSeededRng(seed: string | number): () => number {
  let state = hashSeedToUint32(seed);
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Inclusive random integer in [min, max] using an explicit RNG source.
 */
export function seededRandomInt(
  min: number,
  max: number,
  rng: () => number,
): number {
  const minCeil = Math.ceil(min);
  const maxFloor = Math.floor(max);
  return Math.floor(rng() * (maxFloor - minCeil + 1)) + minCeil;
}

/**
 * Selects a random element from a non-empty array using an explicit RNG source.
 */
export function seededRandomElement<T>(
  array: readonly T[],
  rng: () => number,
): T {
  return array[seededRandomInt(0, array.length - 1, rng)] as T;
}

/**
 * Shuffles an array in place (Fisher-Yates) using an explicit RNG source.
 */
export function seededShuffle(elements: unknown[], rng: () => number): void {
  for (let i = elements.length - 1; i > 0; i--) {
    const j = seededRandomInt(0, i, rng);
    const temp = elements[i];
    elements[i] = elements[j];
    elements[j] = temp;
  }
}

/**
 * Selects a Zipf-distributed array index in [0, dictLength - 1] using an
 * explicit RNG source.
 */
export function seededZipfyRandomArrayIndex(
  dictLength: number,
  rng: () => number,
): number {
  if (dictLength <= 0) return 0;
  const gamma = 0.5772156649015329;
  const hN = Math.log(dictLength + 0.5) + gamma;
  const r = rng();
  const inverseCdf = Math.exp(r * hN - gamma) - 0.5;
  return Math.max(0, Math.min(dictLength - 1, Math.floor(inverseCdf)));
}

/**
 * Generates a random digit string of length 1..len using an explicit RNG source.
 */
export function seededGetNumbers(len: number, rng: () => number): string {
  const randLen = seededRandomInt(1, len, rng);
  let ret = "";
  for (let i = 0; i < randLen; i++) {
    const randomNum =
      i === 0 ? seededRandomInt(1, 9, rng) : seededRandomInt(0, 9, rng);
    ret += randomNum.toString();
  }
  return ret;
}
