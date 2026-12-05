// Spotify doesn't publish its limits and changes them without notice, so they are learned from every connected app at
// once: a 429 lowers the shared ceiling for that window to below where the app was refused, and apps working up against
// a ceiling for a while without one raise it again.
import { bump, exclusive, getJson, readCounter, setJson, tryBump, tryGetJson, tryReserveCounters } from "../kv";
import { now } from "../util";
import { logger } from "../../shared/log";
import type { SpotifyQuota } from "../../shared/spotify";

export type Group = "player" | "catalogue";
type Window = "burst" | "day";
type Ceiling = { limit: number | null; strikeAt: number; raisedAt: number };
type Model = Record<Group, Record<Window, Ceiling>>;

const MODEL = "spotify-quota";
const KEEP = 180 * 86400_000;
const WINDOWS = ["burst", "day"] as const;
const LENGTH: Record<Window, number> = { burst: 30, day: 86400 };
// a ceiling has to hold this long before it is tried higher
const PROVEN: Record<Window, number> = { burst: 3600, day: 86400 };
const FLOOR: Record<Window, number> = { burst: 3, day: 300 };
// a refusal asking for a longer wait than this is the daily quota rather than the 30-second window
const QUOTA_WAIT = 1800;
const HEADROOM = 0.9;
const BELOW = 0.8;
const RAISE = 1.25;
const MAX_PACE = 15;
const BATCH = 4;
const CACHE_MS = 3_000;

const log = logger("spotify-quota");

export const groupOf = (path: string): Group => (path.startsWith("/me/player") ? "player" : "catalogue");

const blank = (): Ceiling => ({ limit: null, strikeAt: 0, raisedAt: 0 });
const model = async (): Promise<Model> =>
  (await getJson<Model>(MODEL)) ?? {
    player: { burst: blank(), day: blank() },
    catalogue: { burst: blank(), day: blank() },
  };

const counter = (clientId: string, group: Group, w: Window, at: number) => ({
  key: `spotify-q:${group}:${w}:${clientId}:${Math.floor(at / LENGTH[w])}`,
  ttlMs: (LENGTH[w] + 60) * 1000,
});

const cap = (c: Ceiling) => (c.limit === null ? Infinity : Math.floor(c.limit * HEADROOM));

type Usage = Record<Window, number>;
type Batch = { left: number; used: Usage; ceilings: Model[Group] };
type Reservation = { used: Usage; ceilings: Model[Group] };
type CachedBatch = { until: number; ready: Promise<Batch | null> };
const batches = new Map<string, CachedBatch>();
const batchKey = (clientId: string, group: Group) => `${group}:${clientId}`;

export class QuotaStoreUnavailable extends Error {}

async function reserveBatch(clientId: string, group: Group, at: number): Promise<Batch | null> {
  const { value, ok } = await tryGetJson<Model>(MODEL);
  if (!ok) throw new QuotaStoreUnavailable();
  const ceilings = value?.[group] ?? { burst: blank(), day: blank() };
  const counters = WINDOWS.map((w) => ({ ...counter(clientId, group, w, at), limit: cap(ceilings[w]) }));
  const reserved = await tryReserveCounters(counters, BATCH);
  if (!reserved) throw new QuotaStoreUnavailable();
  const [left, burst, day] = reserved;
  if (!left || burst === undefined || day === undefined) return null;
  return { left, used: { burst, day }, ceilings };
}

async function releaseUnused(clientId: string, group: Group, at: number, entry: CachedBatch): Promise<void> {
  const key = batchKey(clientId, group);
  if (batches.get(key) === entry) batches.delete(key);
  const batch = await entry.ready.catch(() => null);
  if (!batch?.left) return;
  await Promise.all(
    WINDOWS.map((w) => {
      const { key, ttlMs } = counter(clientId, group, w, at);
      if (now() - at < LENGTH[w]) return tryBump(key, -batch.left, ttlMs);
    })
  );
}

/** Takes one prepaid slot. A batch never crosses a counter window boundary. */
export async function reserve(clientId: string, group: Group): Promise<Reservation | null> {
  const key = batchKey(clientId, group);
  for (let round = 0; round < 2; round++) {
    let cached = batches.get(key);
    if (!cached || cached.until <= Date.now()) {
      const at = now();
      const boundary = (Math.floor(at / LENGTH.burst) + 1) * LENGTH.burst * 1000;
      cached = { until: Math.min(Date.now() + CACHE_MS, boundary), ready: reserveBatch(clientId, group, at) };
      const entry = cached;
      batches.set(key, entry);
      setTimeout(() => void releaseUnused(clientId, group, at, entry), entry.until - Date.now()).unref();
    }
    const batch = await cached.ready;
    if (!batch || cached.until <= Date.now()) return null;
    if (!batch.left) {
      if (batches.get(key) === cached) batches.delete(key);
      continue;
    }
    if (batches.get(key) !== cached) return null;
    batch.left--;
    batch.used.burst++;
    batch.used.day++;
    return { used: { ...batch.used }, ceilings: batch.ceilings };
  }
  return null;
}

const canRaise = (c: Ceiling, w: Window, used: number) =>
  c.limit !== null && used >= cap(c) && now() - Math.max(c.strikeAt, c.raisedAt) >= PROVEN[w];

/** Tries a ceiling higher once it has held for a while. */
export async function spent(group: Group, { used, ceilings }: Reservation): Promise<void> {
  if (!WINDOWS.some((w) => canRaise(ceilings[w], w, used[w]))) return;
  await exclusive(MODEL, 5_000, async () => {
    const m = await model();
    let changed = false;
    for (const w of WINDOWS) {
      const c = m[group][w];
      if (c.limit === null || !canRaise(c, w, used[w])) continue;
      c.limit = Math.ceil(c.limit * RAISE);
      c.raisedAt = now();
      changed = true;
      log.warn("Spotify quota ceiling raised", { group, window: w, limit: c.limit });
    }
    if (changed) await setJson(MODEL, m, KEEP);
  });
}

/** Learns from a 429: the ceiling for the window it hit drops below where this app was refused. */
export async function refused(
  clientId: string,
  group: Group,
  retryAfter: number,
  reason: string,
  { used }: Reservation
): Promise<void> {
  batches.delete(batchKey(clientId, group));
  const w: Window = reason === "QUOTA_EXCEEDED" || retryAfter > QUOTA_WAIT ? "day" : "burst";
  const reached = used[w];
  await exclusive(MODEL, 5_000, async () => {
    const m = await model();
    const c = m[group][w];
    const below = Math.max(FLOOR[w], Math.floor(reached * BELOW));
    if (c.limit === null || below < c.limit) {
      c.limit = below;
      log.warn("Spotify quota ceiling lowered", { group, window: w, limit: below, refusedAt: reached });
    }
    c.strikeAt = now();
    await setJson(MODEL, m, KEEP);
  });
}

/** How much longer than usual to wait between polls, so this app's day lasts until its allowance renews. */
export async function pace(clientId: string, group: Group): Promise<number> {
  const day = (await model())[group].day;
  if (day.limit === null) return 1;
  const { key, ttlMs } = counter(clientId, group, "day", now());
  const used = await bump(key, 0, ttlMs);
  const left = cap(day) - used;
  if (left <= 0) return MAX_PACE;
  const elapsed = Math.max(60, now() % LENGTH.day);
  const remaining = LENGTH.day - (now() % LENGTH.day);
  return Math.min(MAX_PACE, Math.max(1, ((used / elapsed) * remaining) / left));
}

export async function quotaSnapshot(clientId: string, group: Group): Promise<SpotifyQuota[]> {
  const at = now();
  const snapshot = await tryGetJson<Model>(MODEL);
  return Promise.all(
    WINDOWS.map(async (window) => {
      const { key } = counter(clientId, group, window, at);
      const used = await readCounter(key);
      const ceiling = snapshot.ok ? snapshot.value?.[group][window] : undefined;
      return {
        window,
        used,
        ceiling: ceiling?.limit ?? null,
        budget: ceiling?.limit != null ? cap(ceiling) : null,
        resetAt: (Math.floor(at / LENGTH[window]) + 1) * LENGTH[window],
        lastRefusal: ceiling?.strikeAt || null,
      };
    })
  );
}
