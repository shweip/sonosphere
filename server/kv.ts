import { RedisClient } from "bun";
import { logger } from "../shared/log";

const log = logger("kv");

const PREFIX = "spin:";
const url = process.env.VALKEY_URL || "";
// fail at once while disconnected instead of queueing, so an outage cannot stall requests
const options = { connectionTimeout: 2000, autoReconnect: true, enableOfflineQueue: false };
const hot = globalThis as { __spinKv?: (RedisClient | null)[] };
for (const c of hot.__spinKv ?? []) c?.close();
const client = url ? new RedisClient(url, options) : null;
hot.__spinKv = [client];
let warnedAt = 0;
let retriedAt = 0;
// no top-level await: this module sits inside import cycles, where one would stall loading
let ready: Promise<unknown> | null = null;
if (client) {
  const connecting = client.connect();
  connecting.catch((e) => warn(e));
  ready = Promise.race([connecting.catch(() => {}), Bun.sleep(2000)]).then(() => {
    ready = null;
  });
}

type MemoryEntry = { v: string; until: number };
const memory = new Map<string, MemoryEntry>();
const memGet = (k: string) => {
  const e = memory.get(k);
  if (e && e.until <= Date.now()) {
    memory.delete(k);
    return null;
  }
  return e?.v ?? null;
};

type Window = { times: number[]; head: number };
const memWindows = new Map<string, Window>();

type CountEntry = { n: number; until: number };
const memCounts = new Map<string, CountEntry>();
type Deadline = { key: string; until: number };
// expiry index so overflow drains due counters instead of scanning all of memCounts
const countDeadlines: Deadline[] = [];

const localListeners = new Map<string, Set<(msg: string) => void>>();

const SWEEP_BUDGET = 1000;
let memorySweep: Iterator<[string, MemoryEntry]> | null = null;
let windowSweep: Iterator<[string, Window]> | null = null;

function sweepExpired<K, V>(
  map: Map<K, V>,
  cursor: Iterator<[K, V]> | null,
  t: number,
  expired: (value: V, at: number) => boolean
) {
  const it = cursor ?? map.entries();
  for (let n = 0; n < SWEEP_BUDGET; n++) {
    const next = it.next();
    if (next.done) return null;
    if (expired(next.value[1], t)) map.delete(next.value[0]);
  }
  return it;
}

function scheduleCount(key: string, until: number) {
  const item = { key, until };
  countDeadlines.push(item);
  let i = countDeadlines.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (countDeadlines[parent]!.until <= until) break;
    countDeadlines[i] = countDeadlines[parent]!;
    i = parent;
  }
  countDeadlines[i] = item;
}

function popDeadline(): Deadline {
  const top = countDeadlines[0]!;
  const last = countDeadlines.pop()!;
  if (countDeadlines.length) {
    let i = 0;
    while (true) {
      const left = i * 2 + 1;
      if (left >= countDeadlines.length) break;
      const right = left + 1;
      const child =
        right < countDeadlines.length && countDeadlines[right]!.until < countDeadlines[left]!.until ? right : left;
      if (countDeadlines[child]!.until >= last.until) break;
      countDeadlines[i] = countDeadlines[child]!;
      i = child;
    }
    countDeadlines[i] = last;
  }
  return top;
}

function sweepCounts(t: number, limit: number) {
  let popped = 0;
  while (popped < limit && countDeadlines.length && countDeadlines[0]!.until <= t) {
    const { key, until } = popDeadline();
    popped++;
    if (memCounts.get(key)?.until === until) memCounts.delete(key);
  }
}

const g = globalThis as { __spinKvSweep?: ReturnType<typeof setInterval> };
clearInterval(g.__spinKvSweep);
g.__spinKvSweep = setInterval(() => {
  const t = Date.now();
  memorySweep = sweepExpired(memory, memorySweep, t, (e, at) => e.until <= at);
  windowSweep = sweepExpired(
    memWindows,
    windowSweep,
    t,
    (w, at) => w.head >= w.times.length || w.times[w.times.length - 1]! < at - 3600_000
  );
  sweepCounts(t, SWEEP_BUDGET);
}, 60_000);
g.__spinKvSweep.unref();

// sliding window as a sorted set of attempt times; an attempt over the limit is not counted
const SLIDING_WINDOW = `
local function attempt(key, now, win, max, member)
  redis.call('ZREMRANGEBYSCORE', key, 0, now - win)
  if redis.call('ZCARD', key) >= max then return 0 end
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, win)
  return 1
end`;
const WINDOW = `${SLIDING_WINDOW}
return attempt(KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4])`;

function attemptLocal(key: string, max: number, ms: number, t: number) {
  let w = memWindows.get(key);
  if (!w) {
    w = { times: [], head: 0 };
    memWindows.set(key, w);
  }
  const cutoff = t - ms;
  while (w.head < w.times.length && w.times[w.head]! <= cutoff) w.head++;
  if (w.head > 0 && w.head * 2 >= w.times.length) {
    w.times = w.times.slice(w.head);
    w.head = 0;
  }
  if (w.times.length - w.head >= max) return false;
  w.times.push(t);
  return true;
}

function popLocal(key: string) {
  const w = memWindows.get(key);
  if (!w || w.head >= w.times.length) return;
  w.times.pop();
}

/** False once there have been `max` attempts within the last `ms`. Falls back to memory when Valkey is down. */
export async function attempt(key: string, max: number, ms: number, strict = false): Promise<boolean> {
  const t = Date.now();
  if (!client) return attemptLocal(key, max, ms, t);
  if (ready) await ready;
  try {
    const args = [WINDOW, "1", PREFIX + "rl:" + key, String(t), String(ms), String(max), `${t}:${Math.random()}`];
    return Number(await client.send("EVAL", args)) === 1;
  } catch (e) {
    warn(e);
    return strict ? false : attemptLocal(key, max, ms, t);
  }
}

/** Gives back the latest attempt, for work that failed before it happened. */
export async function refund(key: string): Promise<void> {
  popLocal(key);
  if (!client) return;
  if (ready) await ready;
  try {
    await client.send("ZPOPMAX", [PREFIX + "rl:" + key]);
  } catch (e) {
    warn(e);
  }
}

// Increment and expiry travel together, and a counter left without one by an old failure is repaired.
const INCREMENT = `
local function bump(key, by, ttl)
  local n = redis.call('INCRBY', key, by)
  if redis.call('PTTL', key) < 0 then redis.call('PEXPIRE', key, ttl) end
  return n
end`;
const COUNTER = `${INCREMENT}
return bump(KEYS[1], ARGV[1], ARGV[2])`;

function bumpLocal(key: string, by: number, ttlMs: number) {
  const t = Date.now();
  let entry = memCounts.get(key);
  if (!entry || entry.until <= t) {
    entry = { n: 0, until: t + ttlMs };
    memCounts.set(key, entry);
    scheduleCount(key, entry.until);
  }
  entry.n += by;
  if (memCounts.size > 10_000) sweepCounts(t, Infinity);
  return entry.n;
}

/** Adds `by` to a counter that lasts `ttlMs` from first use; null when the shared store failed. */
export async function tryBump(key: string, by: number, ttlMs: number): Promise<number | null> {
  if (!client) return bumpLocal(key, by, ttlMs);
  if (ready) await ready;
  try {
    const args = [COUNTER, "1", PREFIX + "n:" + key, String(by), String(Math.ceil(ttlMs))];
    return Number(await client.send("EVAL", args));
  } catch (e) {
    warn(e);
    return null;
  }
}

/** Adds `by` to a counter that lasts `ttlMs` from first use; returns the new total. Falls back to memory when Valkey is down. */
export async function bump(key: string, by: number, ttlMs: number): Promise<number> {
  return (await tryBump(key, by, ttlMs)) ?? bumpLocal(key, by, ttlMs);
}

/** Reads a counter without creating it or changing its expiry. Null means the shared store failed. */
export async function readCounter(key: string): Promise<number | null> {
  if (!client) {
    const entry = memCounts.get(key);
    return entry && entry.until > Date.now() ? entry.n : 0;
  }
  if (ready) await ready;
  try {
    return Number((await client.get(PREFIX + "n:" + key)) ?? 0);
  } catch (error) {
    warn(error);
    return null;
  }
}

type CounterLimit = { key: string; ttlMs: number; limit: number };

const RESERVE = `
local size, totals = tonumber(ARGV[1]), {}
for i, key in ipairs(KEYS) do
  local used = tonumber(redis.call('GET', key)) or 0
  local limit = tonumber(ARGV[2 * i])
  if limit >= 0 then size = math.min(size, limit - used) end
  totals[i] = used
end
if size <= 0 then return {0} end
for i, key in ipairs(KEYS) do
  redis.call('INCRBY', key, size)
  if redis.call('PTTL', key) < 0 then redis.call('PEXPIRE', key, ARGV[2 * i + 1]) end
end
table.insert(totals, 1, size)
return totals`;

/** Reserves up to `size` units in every counter together. Null when the shared store could not be reached. */
export async function tryReserveCounters(counters: CounterLimit[], size: number): Promise<number[] | null> {
  if (client) {
    if (ready) await ready;
    const keys = counters.map(({ key }) => PREFIX + "n:" + key);
    const limits = counters.flatMap(({ limit, ttlMs }) => [String(Number.isFinite(limit) ? limit : -1), String(ttlMs)]);
    try {
      const result = await client.send("EVAL", [RESERVE, String(keys.length), ...keys, String(size), ...limits]);
      if (Array.isArray(result)) return result.map(Number);
    } catch (e) {
      warn(e);
    }
    return null;
  }

  const counts = counters.map(({ key, ttlMs }) => bumpLocal(key, 0, ttlMs));
  const reserved = Math.min(size, ...counters.map(({ limit }, i) => limit - counts[i]!));
  if (reserved <= 0) return [0];
  for (const { key, ttlMs } of counters) bumpLocal(key, reserved, ttlMs);
  return [reserved, ...counts];
}

/** Reserves up to `size` units in every counter together. Returns zero when no units were available. */
export async function reserveCounters(counters: CounterLimit[], size: number): Promise<number[]> {
  return (await tryReserveCounters(counters, size)) ?? [0];
}

/** Fixed window. Returns 0 while within `max`, otherwise the seconds until the window resets. */
export const hits = (key: string, max: number, seconds: number) => charge(key, 1, max, seconds);

/** Charges `count` against a fixed window, for work measured in items rather than requests. */
export async function charge(key: string, count: number, max: number, seconds: number): Promise<number> {
  const window = fixedWindow(key, max, seconds, Date.now());
  return windowWait(window, await bump(window.key, count, window.ttl));
}

function fixedWindow(key: string, max: number, seconds: number, now: number) {
  const ms = seconds * 1000;
  const slot = Math.floor(now / ms);
  return { key: `w:${key}:${seconds}:${slot}`, ttl: ms + 1000, resets: (slot + 1) * ms, max };
}

function windowWait(window: ReturnType<typeof fixedWindow>, total: number) {
  return total <= window.max ? 0 : Math.max(1, Math.ceil((window.resets - Date.now()) / 1000));
}

const HIT_WINDOWS = `
local counts = {}
for i, key in ipairs(KEYS) do
  local n = redis.pcall('INCRBY', key, 1)
  if type(n) == 'number' then
    if redis.call('PTTL', key) < 0 then redis.call('PEXPIRE', key, ARGV[i]) end
    counts[i] = n
  else
    counts[i] = false
  end
end
return counts
`;

/** Charges every fixed window in one Valkey call and returns the longest retry delay. */
export async function hitWindows(rules: readonly (readonly [key: string, max: number, seconds: number])[]) {
  if (!rules.length) return 0;
  const now = Date.now();
  const windows = rules.map(([key, max, seconds]) => fixedWindow(key, max, seconds, now));
  let counts: (number | null)[] = [];
  if (client) {
    if (ready) await ready;
    try {
      const keys = windows.map(({ key }) => PREFIX + "n:" + key);
      const ttls = windows.map(({ ttl }) => String(Math.ceil(ttl)));
      counts = (await client.send("EVAL", [HIT_WINDOWS, String(keys.length), ...keys, ...ttls])) as typeof counts;
      if (counts.some((n) => typeof n !== "number")) warn("Could not increment a rate limit counter");
    } catch (e) {
      warn(e);
    }
  }
  let wait = 0;
  for (const [i, window] of windows.entries()) {
    const n = counts[i];
    const total = typeof n === "number" ? n : bumpLocal(window.key, 1, window.ttl);
    wait = Math.max(wait, windowWait(window, total));
  }
  return wait;
}

export type RateWindow = { key: string; max: number; seconds: number; kind: "fixed" | "sliding" };

const RATE_WINDOWS = `${SLIDING_WINDOW}
${INCREMENT}
local now, member = tonumber(ARGV[1]), ARGV[2]
local results = {}
for i, key in ipairs(KEYS) do
  local offset = i * 3 - 1
  local kind, max, ms = ARGV[offset + 1], tonumber(ARGV[offset + 2]), tonumber(ARGV[offset + 3])
  local ok, result, allowed
  if kind == 'sliding' then
    ok, result = pcall(attempt, key, now, ms, max, member .. ':' .. i)
    allowed = ok and result == 1
  else
    ok, result = pcall(bump, key, 1, ms + 1000)
    allowed = ok and result <= max
  end
  if not ok then break end
  results[i] = allowed and 1 or 0
  if not allowed then break end
end
return results`;

/** Returns 0 for an accepted window, -1 for a sliding rejection, or a fixed window's Retry-After. */
export async function rateWindows(windows: readonly RateWindow[]): Promise<number[]> {
  if (!windows.length) return [];
  const now = Date.now();
  const checks = windows.map(({ key, max, seconds, kind }) => {
    const ms = seconds * 1000;
    const slot = Math.floor(now / ms);
    const storageKey = kind === "sliding" ? key : `w:${key}:${seconds}:${slot}`;
    return { storageKey, max, ms, kind, resetAt: (slot + 1) * ms };
  });

  let results: number[] = [];
  if (client) {
    if (ready) await ready;
    const keys = checks.map(({ kind, storageKey }) => PREFIX + (kind === "sliding" ? "rl:" : "n:") + storageKey);
    const args = checks.flatMap(({ kind, max, ms }) => [kind, String(max), String(ms)]);
    try {
      const reply = await client.send("EVAL", [
        RATE_WINDOWS,
        String(keys.length),
        ...keys,
        String(now),
        `${now}:${Math.random()}`,
        ...args,
      ]);
      results = (reply as number[]).map(Number);
      if (results.length < checks.length && results.at(-1) !== 0) warn("Could not check a rate limit window");
    } catch (e) {
      warn(e);
    }
  }

  if (results.at(-1) !== 0) {
    for (const { storageKey, max, ms, kind } of checks.slice(results.length)) {
      const allowed =
        kind === "sliding" ? attemptLocal(storageKey, max, ms, now) : bumpLocal(storageKey, 1, ms + 1000) <= max;
      results.push(Number(allowed));
      if (!allowed) break;
    }
  }

  const finishedAt = Date.now();
  return results.map((allowed, index) => {
    if (allowed) return 0;
    const { kind, resetAt } = checks[index]!;
    return kind === "sliding" ? -1 : Math.max(1, Math.ceil((resetAt - finishedAt) / 1000));
  });
}

/** `ok` is false when the shared store failed and the value came from this process's fallback. */
export async function tryGetJson<T>(key: string): Promise<{ value: T | null; ok: boolean }> {
  if (ready) await ready;
  try {
    const raw = client ? await client.get(PREFIX + key) : memGet(key);
    return { value: raw === null ? null : (JSON.parse(raw) as T), ok: true };
  } catch (e) {
    warn(e);
    const raw = memGet(key);
    return { value: raw === null ? null : (JSON.parse(raw) as T), ok: false };
  }
}

export async function getJson<T>(key: string): Promise<T | null> {
  return (await tryGetJson<T>(key)).value;
}

export async function getManyJson<T>(keys: readonly string[]): Promise<(T | null)[]> {
  if (!keys.length) return [];
  const parse = (raw: string | null) => (raw === null ? null : (JSON.parse(raw) as T));
  if (client) {
    if (ready) await ready;
    try {
      const values = (await client.send(
        "MGET",
        keys.map((key) => PREFIX + key)
      )) as (string | null)[];
      return keys.map((key, i) => {
        try {
          return parse(values[i] ?? null);
        } catch (e) {
          warn(e);
          return parse(memGet(key));
        }
      });
    } catch (e) {
      warn(e);
    }
  }
  return keys.map((key) => parse(memGet(key)));
}

export async function setJson(key: string, value: unknown, ttlMs: number): Promise<void> {
  await trySetJson(key, value, ttlMs);
}

export async function trySetJson(key: string, value: unknown, ttlMs: number): Promise<boolean> {
  const raw = JSON.stringify(value);
  if (!client) {
    memory.set(key, { v: raw, until: Date.now() + ttlMs });
    return true;
  }
  if (ready) await ready;
  try {
    return (await client.send("SET", [PREFIX + key, raw, "PX", String(Math.ceil(ttlMs))])) === "OK";
  } catch (e) {
    warn(e);
    memory.set(key, { v: raw, until: Date.now() + ttlMs });
    return false;
  }
}

/** Reads and deletes in one step, so only one caller ever gets the value. */
export async function takeJson<T>(key: string): Promise<T | null> {
  if (!client) {
    const raw = memGet(key);
    memory.delete(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  }
  if (ready) await ready;
  try {
    const raw = (await client.send("GETDEL", [PREFIX + key])) as string | null;
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch (e) {
    warn(e);
    const raw = memGet(key);
    memory.delete(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  }
}

const SET_ADD = `
 local cap, n, accepted = tonumber(ARGV[1]), redis.call('SCARD', KEYS[1]), 0
 for i = 2, #ARGV do
   if n < cap then
     n = n + redis.call('SADD', KEYS[1], ARGV[i])
     accepted = accepted + 1
   else
     accepted = accepted + redis.call('SISMEMBER', KEYS[1], ARGV[i])
   end
 end
 return accepted`;

const memSets = new Map<string, Set<string>>();

/** Returns how many members are queued, including members already present. */
export async function setAdd(key: string, members: string[], cap: number): Promise<number> {
  if (!members.length) return 0;
  if (!client) {
    const set = memSets.get(key) ?? new Set();
    memSets.set(key, set);
    let accepted = 0;
    for (const m of members) {
      if (set.size >= cap && !set.has(m)) continue;
      set.add(m);
      accepted++;
    }
    return accepted;
  }
  if (ready) await ready;
  try {
    return Number(await client.send("EVAL", [SET_ADD, "1", PREFIX + "s:" + key, String(cap), ...members]));
  } catch (e) {
    warn(e);
    return 0;
  }
}

type SetBatch<T> = { token: string; members: string[]; progress?: T };

const CLAIM_SET = `
 local batch = redis.call('GET', KEYS[2])
 if batch then return batch end
 local members = redis.call('SRANDMEMBER', KEYS[1], ARGV[1])
 if #members == 0 then return false end
 batch = cjson.encode({token = ARGV[2], members = members})
 redis.call('SET', KEYS[2], batch)
 redis.call('SREM', KEYS[1], unpack(members))
 return batch`;

const FINISH_SET = `
 local batch = redis.call('GET', KEYS[1])
 if not batch or cjson.decode(batch).token ~= ARGV[1] then return 0 end
 if ARGV[2] == '' then redis.call('DEL', KEYS[1])
 else redis.call('SET', KEYS[1], ARGV[2]) end
 return 1`;

const memSetBatches = new Map<string, SetBatch<unknown>>();
const setBatchKey = (key: string) => PREFIX + "set-batch:" + key;

/** Moves a batch to persistent in-flight storage, or returns the batch left by the last attempt. */
export async function setClaim<T = never>(key: string, n: number): Promise<SetBatch<T> | null> {
  const token = crypto.randomUUID();
  if (!client) {
    const active = memSetBatches.get(key);
    if (active) return active as SetBatch<T>;
    const pending = memSets.get(key);
    if (!pending?.size) return null;
    const members: string[] = [];
    for (const member of pending) {
      members.push(member);
      pending.delete(member);
      if (members.length === n) break;
    }
    const batch = { token, members };
    memSetBatches.set(key, batch);
    return batch;
  }
  if (ready) await ready;
  const raw = await client.send("EVAL", [CLAIM_SET, "2", PREFIX + "s:" + key, setBatchKey(key), String(n), token]);
  return typeof raw === "string" ? (JSON.parse(raw) as SetBatch<T>) : null;
}

/** Checkpoints or acknowledges a claimed batch only if it still has the same token. */
export async function setFinish<T>(key: string, batch: SetBatch<T>, progress?: T): Promise<void> {
  const next = progress === undefined ? null : { ...batch, token: crypto.randomUUID(), progress };
  if (!client) {
    if (memSetBatches.get(key)?.token === batch.token) {
      if (next) memSetBatches.set(key, next);
      else memSetBatches.delete(key);
      return;
    }
  } else {
    if (ready) await ready;
    const args = [FINISH_SET, "1", setBatchKey(key), batch.token, next ? JSON.stringify(next) : ""];
    if (Number(await client.send("EVAL", args)) === 1) return;
  }
  throw new Error(`Set batch changed: ${key}`);
}

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;
const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`;

// renew resolves false once another owner holds the lock or it has expired, and throws when it cannot tell
type Lock = { release: () => Promise<void>; renew: () => Promise<boolean> };

export class LeaseLost extends Error {
  constructor(name: string) {
    super(`Lost the ${name} lease`);
  }
}

/** Lets a job stop, or refuse to commit, once its lease is no longer held. */
export type Lease = { signal: AbortSignal; check: () => void };

async function claim(name: string, ttlMs: number): Promise<Lock | null> {
  const key = "lock:" + name;
  const token = crypto.randomUUID();
  if (!client) {
    if (memGet(key) !== null) return null;
    memory.set(key, { v: token, until: Date.now() + ttlMs });
    return {
      release: async () => {
        if (memGet(key) === token) memory.delete(key);
      },
      renew: async () => {
        if (memGet(key) !== token) return false;
        memory.set(key, { v: token, until: Date.now() + ttlMs });
        return true;
      },
    };
  }
  if (ready) await ready;
  try {
    const res = await client.send("SET", [PREFIX + key, token, "NX", "PX", String(Math.ceil(ttlMs))]);
    if (res !== "OK") return null;
  } catch (e) {
    warn(e);
    return null;
  }
  return {
    release: async () => {
      try {
        await client.send("EVAL", [RELEASE, "1", PREFIX + key, token]);
      } catch (e) {
        warn(e);
      }
    },
    renew: async () =>
      Number(await client.send("EVAL", [RENEW, "1", PREFIX + key, token, String(Math.ceil(ttlMs))])) === 1,
  };
}

const held = new Set<Promise<void>>();
let closing = false;

/**
 * Runs a job in one process at a time; returns null without running it if another process holds `name`.
 * The lock is renewed while the job runs, so `ttlMs` only bounds how long a dead process keeps it.
 * If renewal finds the lock gone, or cannot reach the store before it would expire, the lease's signal aborts.
 */
export async function exclusive<T>(name: string, ttlMs: number, job: (lease: Lease) => Promise<T>): Promise<T | null> {
  if (closing) return null;
  const lock = await claim(name, ttlMs);
  if (!lock) return null;
  if (closing) {
    await lock.release();
    return null;
  }
  const settled = Promise.withResolvers<void>();
  held.add(settled.promise);
  const lost = new AbortController();
  const lease: Lease = {
    signal: lost.signal,
    check: () => {
      if (lost.signal.aborted) throw new LeaseLost(name);
    },
  };
  let expires = Date.now() + ttlMs;
  const renewing = setInterval(async () => {
    if (lost.signal.aborted) return;
    const asked = Date.now();
    try {
      if (await lock.renew()) expires = asked + ttlMs;
      else lost.abort(new LeaseLost(name));
    } catch (e) {
      warn(e);
      if (Date.now() >= expires) lost.abort(new LeaseLost(name));
    }
  }, ttlMs / 3);
  try {
    return await job(lease);
  } finally {
    clearInterval(renewing);
    try {
      await lock.release();
    } finally {
      held.delete(settled.promise);
      settled.resolve();
    }
  }
}

export const drainLeases = () => {
  closing = true;
  return Promise.all([...held]).then(() => {});
};

// subscriptions need their own connection and do not survive a reconnect, so they are remade on every connect
const remoteListeners = new Map<string, Set<(msg: string) => void>>();
let subscriber: RedisClient | null = null;

async function listen(channel: string) {
  if (!subscriber?.connected) return;
  // never two handlers for one channel
  try {
    await subscriber.unsubscribe(PREFIX + channel);
  } catch (e) {
    log.debug("could not unsubscribe before resubscribing", { channel, error: e });
  }
  await subscriber.subscribe(PREFIX + channel, (msg: string) => {
    for (const f of remoteListeners.get(channel) ?? []) f(msg);
  });
}

export function subscribe(channel: string, fn: (msg: string) => void): void {
  const local = localListeners.get(channel) ?? new Set();
  local.add(fn);
  localListeners.set(channel, local);
  if (!client) return;
  const remote = remoteListeners.get(channel) ?? new Set();
  const isFirst = !remote.size;
  remote.add(fn);
  remoteListeners.set(channel, remote);
  if (!subscriber) {
    subscriber = new RedisClient(url, options);
    hot.__spinKv = [client, subscriber];
    subscriber.onconnect = () => {
      for (const ch of remoteListeners.keys()) listen(ch).catch((e) => warn(e));
    };
    subscriber.connect().catch((e) => warn(e));
  } else if (isFirst) {
    listen(channel).catch((e) => warn(e));
  }
}

/** When Valkey is down, only this process's subscribers get the message. */
export async function publish(channel: string, msg: string): Promise<void> {
  if (client) {
    if (ready) await ready;
    try {
      await client.publish(PREFIX + channel, msg);
      return;
    } catch (e) {
      warn(e);
    }
  }
  for (const f of localListeners.get(channel) ?? []) f(msg);
}

function warn(e: unknown) {
  // the client gives up reconnecting after a while; failed commands start it again
  if (client && Date.now() - retriedAt > 5000) {
    retriedAt = Date.now();
    if (!client.connected) client.connect().catch(() => {});
    if (subscriber && !subscriber.connected) subscriber.connect().catch(() => {});
  }
  if (Date.now() - warnedAt < 60_000) return;
  warnedAt = Date.now();
  console.error("Valkey unavailable, carrying on without it:", e instanceof Error ? e.message : e);
}
