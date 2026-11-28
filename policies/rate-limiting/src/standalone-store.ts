import type {
  LimitDecision,
  RateLimitDecision,
  RateLimitStore,
  StandaloneStoreOptions,
} from "./types.js";
const SWEEP_ENTRIES = 64;

interface Entry {
  count: number;
  resetAt: number;
}
export function createStandaloneStore(
  options: StandaloneStoreOptions = {},
): RateLimitStore {
  const maximum = options.maxEntries ?? 100_000;
  if (!Number.isSafeInteger(maximum) || maximum < 1)
    throw new RangeError("maxEntries must be a positive safe integer");
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let closed = false;
  let sweep = entries.entries();

  function sweepExpired(timestamp: number): void {
    for (let index = 0; index < SWEEP_ENTRIES; index++) {
      const item = sweep.next();
      if (item.done) {
        sweep = entries.entries();
        break;
      }
      const [key, entry] = item.value;
      if (entry.resetAt <= timestamp) entries.delete(key);
    }
  }

  return {
    async consume(charges) {
      if (closed) throw new Error("rate-limit store is closed");
      if (new Set(charges.map((charge) => charge.key)).size !== charges.length)
        throw new TypeError("an atomic rate-limit batch repeats a counter");
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp < 0)
        throw new RangeError(
          "rate-limit clock must be safe epoch milliseconds",
        );

      /* Validate the complete batch before changing quota state. */
      const states = charges.map((charge) => {
        if (
          ![charge.capacity, charge.cost, charge.windowSeconds].every(
            (value) => Number.isSafeInteger(value) && value > 0,
          ) ||
          !Number.isSafeInteger(charge.windowSeconds * 1_000)
        )
          throw new RangeError("rate-limit fields exceed safe integer bounds");
        const windowMs = charge.windowSeconds * 1_000;
        const resetAt = (Math.floor(timestamp / windowMs) + 1) * windowMs;
        if (!Number.isSafeInteger(resetAt))
          throw new RangeError("rate-limit reset exceeds safe integer bounds");
        const existing = entries.get(charge.key);
        const live = existing !== undefined && existing.resetAt > timestamp;
        return {
          charge,
          resetAt: live ? existing.resetAt : resetAt,
          count: live ? existing.count : 0,
        };
      });

      /* Expire accessed counters independently of sweep progress. */
      for (const state of states) {
        const entry = entries.get(state.charge.key);
        if (entry !== undefined && entry.resetAt <= timestamp)
          entries.delete(state.charge.key);
      }
      sweepExpired(timestamp);
      const newCount = states.filter(
        (state) => !entries.has(state.charge.key),
      ).length;
      if (entries.size + newCount > maximum)
        throw new Error("standalone rate-limit store capacity exceeded");
      /* Decide the complete batch before committing any increments. */
      const violated = states.some(
        (state) => state.charge.cost > state.charge.capacity ||
          state.count > state.charge.capacity - state.charge.cost,
      );
      if (!violated)
        for (const state of states)
          entries.set(state.charge.key, {
            count: state.count + state.charge.cost,
            resetAt: state.resetAt,
          });
      const limits: LimitDecision[] = states.map((state) =>
        Object.freeze({
          policy: state.charge.policy,
          capacity: state.charge.capacity,
          windowSeconds: state.charge.windowSeconds,
          remaining: Math.max(
            0,
            state.charge.capacity -
              state.count -
              (violated ? 0 : state.charge.cost),
          ),
          resetAfterSeconds: Math.max(
            0,
            Math.ceil((state.resetAt - timestamp) / 1_000),
          ),
          violated: state.charge.cost > state.charge.capacity ||
            state.count > state.charge.capacity - state.charge.cost,
        }),
      );
      return Object.freeze({
        allowed: !violated,
        limits: Object.freeze(limits),
      }) as RateLimitDecision;
    },
    close() {
      closed = true;
      entries.clear();
      sweep = entries.entries();
    },
  };
}
