/**
 * Deterministic, zero-dependency Property-Based Testing engine with automatic shrinking.
 * Uses a fixed default seed (overridable via CLUB_PBT_SEED) so CI failures reproduce verbatim.
 */

export interface Prng {
  readonly nextUint32: () => number;
  readonly nextFloat: () => number;
  readonly nextInt: (min: number, max: number) => number;
}

function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextFloat = (): number => nextUint32() / 0x1_0000_0000;
  const nextInt = (min: number, max: number): number => {
    if (max <= min) return min;
    const span = max - min + 1;
    return min + (nextUint32() % span);
  };
  return { nextUint32, nextFloat, nextInt };
}

export interface Arbitrary<A> {
  readonly generate: (rng: Prng) => A;
  readonly shrink: (value: A) => Iterable<A>;
}

function* shrinkInt(value: number, min: number, max: number): Generator<number> {
  const target = min <= 0 && max >= 0 ? 0 : min;
  if (value === target) return;
  yield target;
  let step = value - target;
  while (Math.abs(step) > 1) {
    step = step > 0 ? Math.floor(step / 2) : Math.ceil(step / 2);
    const candidate = value - step;
    if (candidate >= min && candidate <= max && candidate !== value) {
      yield candidate;
    }
  }
}

export const arb = {
  constant<A>(value: A): Arbitrary<A> {
    return {
      generate: () => value,
      shrink: () => [],
    };
  },

  bool(): Arbitrary<boolean> {
    return {
      generate: (rng) => (rng.nextUint32() & 1) === 1,
      *shrink(value) {
        if (value) yield false;
      },
    };
  },

  int(min: number, max: number): Arbitrary<number> {
    return {
      generate: (rng) => rng.nextInt(min, max),
      shrink: (value) => shrinkInt(value, min, max),
    };
  },

  float(min: number, max: number): Arbitrary<number> {
    return {
      generate: (rng) => min + rng.nextFloat() * (max - min),
      *shrink(value) {
        if (!Number.isFinite(value)) return;
        const target = min <= 0 && max >= 0 ? 0 : min;
        if (value === target) return;
        yield target;
        const rounded = Math.round(value * 100) / 100;
        if (rounded !== value && rounded >= min && rounded <= max) yield rounded;
        const mid = (value + target) / 2;
        if (mid !== value && mid >= min && mid <= max) yield mid;
      },
    };
  },

  oneOf<const T extends ReadonlyArray<unknown>>(values: T): Arbitrary<T[number]> {
    return {
      generate: (rng) => values[rng.nextInt(0, values.length - 1)] as T[number],
      *shrink(value) {
        const idx = values.indexOf(value);
        if (idx > 0) {
          yield values[0] as T[number];
          if (idx > 1) yield values[Math.floor(idx / 2)] as T[number];
        }
      },
    };
  },

  string(alphabet: string, minLen = 0, maxLen = 16): Arbitrary<string> {
    return {
      generate: (rng) => {
        const len = rng.nextInt(minLen, maxLen);
        let out = "";
        for (let i = 0; i < len; i++) {
          out += alphabet[rng.nextInt(0, alphabet.length - 1)]!;
        }
        return out;
      },
      *shrink(value) {
        if (value.length <= minLen) return;
        if (minLen === 0) yield "";
        const half = Math.max(minLen, Math.floor(value.length / 2));
        if (half < value.length) {
          yield value.slice(0, half);
          yield value.slice(value.length - half);
        }
        if (value.length - 1 >= minLen) {
          yield value.slice(0, value.length - 1);
          yield value.slice(1);
        }
      },
    };
  },

  array<A>(elem: Arbitrary<A>, minLen = 0, maxLen = 20): Arbitrary<ReadonlyArray<A>> {
    return {
      generate: (rng) => {
        const len = rng.nextInt(minLen, maxLen);
        const result: A[] = [];
        for (let i = 0; i < len; i++) result.push(elem.generate(rng));
        return result;
      },
      *shrink(value) {
        if (value.length > minLen) {
          if (minLen === 0) yield [];
          const half = Math.max(minLen, Math.floor(value.length / 2));
          if (half < value.length) {
            yield value.slice(0, half);
            yield value.slice(value.length - half);
          }
          for (let i = 0; i < value.length; i++) {
            const without = value.filter((_, idx) => idx !== i);
            if (without.length >= minLen) yield without;
          }
        }
        for (let i = 0; i < value.length; i++) {
          for (const shrunk of elem.shrink(value[i]!)) {
            const copy = value.slice();
            copy[i] = shrunk;
            yield copy;
          }
        }
      },
    };
  },

  record<
    Shape extends Record<
      string,
      {
        readonly generate: (rng: Prng) => unknown;
        readonly shrink: (value: never) => Iterable<unknown>;
      }
    >,
  >(
    shape: Shape,
  ): Arbitrary<{ readonly [K in keyof Shape]: Shape[K] extends Arbitrary<infer V> ? V : never }> {
    type Result = {
      readonly [K in keyof Shape]: Shape[K] extends Arbitrary<infer V> ? V : never;
    };
    const keys = Object.keys(shape) as Array<keyof Shape>;
    return {
      generate: (rng) => {
        const out: Record<string, unknown> = {};
        for (const key of keys) {
          out[key as string] = shape[key]!.generate(rng);
        }
        return out as Result;
      },
      *shrink(value) {
        for (const key of keys) {
          for (const shrunk of shape[key]!.shrink(value[key] as never)) {
            yield { ...value, [key]: shrunk };
          }
        }
      },
    };
  },

  union<
    const Arbs extends ReadonlyArray<{
      readonly generate: (rng: Prng) => unknown;
      readonly shrink: (value: never) => Iterable<unknown>;
    }>,
  >(arbs: Arbs): Arbitrary<ReturnType<Arbs[number]["generate"]>> {
    type UnionValue = ReturnType<Arbs[number]["generate"]>;
    return {
      generate: (rng) => arbs[rng.nextInt(0, arbs.length - 1)]!.generate(rng) as UnionValue,
      // 异构 union 无法仅靠值安全反推所属分支，不做跨分支 shrink 避免构造非法混合对象；外层数组仍可正常缩短序列。
      shrink: () => [],
    };
  },
};

export interface PropertyOptions {
  readonly seed?: number;
  readonly numRuns?: number;
  readonly maxShrinks?: number;
}

function resolveSeed(explicit?: number): number {
  if (explicit !== undefined) return explicit;
  const fromEnv = process.env.CLUB_PBT_SEED;
  if (fromEnv) {
    const parsed = Number.parseInt(fromEnv, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0xc1ab_2026;
}

function formatCounterexample(
  seed: number,
  runIndex: number,
  shrinkSteps: number,
  counterexample: unknown,
  cause: unknown,
): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Property failed after ${runIndex + 1} run(s) [seed=${seed}, shrinks=${shrinkSteps}]\n` +
      `Counterexample: ${JSON.stringify(counterexample)}\n` +
      `Failure: ${detail}`,
  );
}

/** Synchronously runs a deterministic property test and shrinks any counterexample. */
export function forAll<A>(
  arbitrary: Arbitrary<A>,
  predicate: (value: A) => boolean | void,
  options?: PropertyOptions,
): void {
  const seed = resolveSeed(options?.seed);
  const numRuns = options?.numRuns ?? 200;
  const maxShrinks = options?.maxShrinks ?? 100;
  const rng = createPrng(seed);

  const check = (val: A): { ok: true } | { ok: false; cause: unknown } => {
    try {
      const res = predicate(val);
      if (res === false) return { ok: false, cause: new Error("Predicate returned false") };
      return { ok: true };
    } catch (cause) {
      return { ok: false, cause };
    }
  };

  for (let run = 0; run < numRuns; run++) {
    const sample = arbitrary.generate(rng);
    const outcome = check(sample);
    if (outcome.ok) continue;

    let best = sample;
    let bestCause = outcome.cause;
    let shrinks = 0;
    let improved = true;
    while (improved && shrinks < maxShrinks) {
      improved = false;
      for (const candidate of arbitrary.shrink(best)) {
        shrinks++;
        const next = check(candidate);
        if (!next.ok) {
          best = candidate;
          bestCause = next.cause;
          improved = true;
          break;
        }
        if (shrinks >= maxShrinks) break;
      }
    }
    throw formatCounterexample(seed, run, shrinks, best, bestCause);
  }
}

/** Asynchronously runs a deterministic property test and shrinks any counterexample. */
export async function forAllAsync<A>(
  arbitrary: Arbitrary<A>,
  predicate: (value: A) => Promise<boolean | void>,
  options?: PropertyOptions,
): Promise<void> {
  const seed = resolveSeed(options?.seed);
  const numRuns = options?.numRuns ?? 50;
  const maxShrinks = options?.maxShrinks ?? 50;
  const rng = createPrng(seed);

  const check = async (val: A): Promise<{ ok: true } | { ok: false; cause: unknown }> => {
    try {
      const res = await predicate(val);
      if (res === false) return { ok: false, cause: new Error("Predicate returned false") };
      return { ok: true };
    } catch (cause) {
      return { ok: false, cause };
    }
  };

  for (let run = 0; run < numRuns; run++) {
    const sample = arbitrary.generate(rng);
    const outcome = await check(sample);
    if (outcome.ok) continue;

    let best = sample;
    let bestCause = outcome.cause;
    let shrinks = 0;
    let improved = true;
    while (improved && shrinks < maxShrinks) {
      improved = false;
      for (const candidate of arbitrary.shrink(best)) {
        shrinks++;
        const next = await check(candidate);
        if (!next.ok) {
          best = candidate;
          bestCause = next.cause;
          improved = true;
          break;
        }
        if (shrinks >= maxShrinks) break;
      }
    }
    throw formatCounterexample(seed, run, shrinks, best, bestCause);
  }
}
