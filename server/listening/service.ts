import { findItem, resolveTrack, type TrackNames, type TrackRef } from "../catalog/repo";
import { transactRetry, type Tx } from "../db/client";
import { clockOf, localDay, midnight, type Zone } from "../time";
import { billing } from "../catalog/billing";
import { correct } from "../corrections/service";
import { bad, HttpError, throttle } from "../http";
import { tr, type ErrorKey } from "../i18n";
import { charge, getJson, setJson } from "../kv";
import { readNames, namesVersion, writeNames } from "./names-cache";
import type { Locale } from "../../shared/i18n/core";
import { saveRecordingMbids } from "../listenbrainz/repo";
import { clean, norm, now } from "../util";
import * as Sentry from "@sentry/bun";
import * as mbdb from "../metadata/mbdb";
import { coverNowPlaying } from "../metadata/service";
import * as repo from "./repo";
import { listeningChanged } from "../realtime";
import { scoreQueued } from "./suspicion";
import { OLDEST_SCROBBLE, SCROBBLE_FUTURE_GRACE, type ImportRow } from "../../shared/imports";
import {
  type Blasts,
  daysBetween,
  type EditScope,
  type ListeningStats,
  MILESTONES,
  type Milestones,
  type Report,
  type ReportType,
  type ScrobbleResult,
  scrobblesPaused,
} from "../../shared/listening";

/** Nothing about it has been checked yet. */
export type ScrobbleInput = {
  artist?: unknown;
  track?: unknown;
  album?: unknown;
  timestamp?: unknown;
  duration?: unknown;
  /** MusicBrainz's id for the artist, which tells apart artists of one name. */
  artistMbid?: string | null;
};

export const OLDEST = OLDEST_SCROBBLE;

const UPLOAD = /^(.+?)\s+[-–—]\s+(.+)$/;
const uploads = new Map<string, { artist: string; track: string } | null>();

/**
 * A video scrobbled under the channel that uploaded it ("HEMERA", "Jane Remover - Dooo it!"), or with the artist
 * repeated in the title, goes to the artist named in the title when MusicBrainz knows that song and not the one as sent.
 */
export async function unscramble(artist: string, track: string): Promise<{ artist: string; track: string } | null> {
  const m = UPLOAD.exec(track);
  if (!m || !mbdb.mbdbOn) return null;
  const key = `${norm(artist)}\n${norm(track)}`;
  if (uploads.has(key)) return uploads.get(key)!;
  if (!mbdb.available()) return null;
  let found: { artist: string; track: string } | null = null;
  try {
    const real = await mbdb.recordingCorrection({ artist, title: track }, { artist: m[1]!, title: m[2]! });
    if (real) found = { artist: real.artist, track: real.title };
  } catch (e) {
    if (mbdb.isConnectionError(e)) mbdb.pause(e);
    else {
      console.error("unscramble:", e);
      Sentry.captureException(e);
    }
    return null;
  }
  uploads.set(key, found);
  if (uploads.size > 5000) {
    const oldest = uploads.keys().next();
    if (!oldest.done) uploads.delete(oldest.value);
  }
  return found;
}

type PreparedNames = {
  key: string;
  input: ScrobbleInput;
  artist: string;
  track: string;
  album: string;
};

function prepareNames(input: ScrobbleInput): PreparedNames | null {
  const artist = clean(input.artist);
  const track = clean(input.track);
  if (!artist || !track) return null;
  const album = clean(input.album);
  return {
    key: JSON.stringify([artist, track, album, Number(input.duration) || 0, input.artistMbid ?? null]),
    input,
    artist,
    track,
    album,
  };
}

async function calculateNames(prepared: PreparedNames): Promise<TrackNames> {
  let { artist, track } = prepared;
  const sent = artist;
  const moved = await unscramble(artist, track);
  if (moved) ({ artist, track } = moved);
  const fixed = correct(artist, track, prepared.album);
  const billed = await billing(fixed.artist, fixed.track);
  // the id was for the name as sent
  const artistMbid = norm(billed.artist) === norm(sent) ? prepared.input.artistMbid : null;
  const sentDuration = Number(prepared.input.duration);
  const duration =
    Number.isFinite(sentDuration) && sentDuration > 0 && sentDuration <= 86_400 ? Math.round(sentDuration) : 0;
  return { ...fixed, ...billed, duration, artistMbid };
}

const computing = new Map<string, Promise<TrackNames>>();

async function preparedNames(prepared: PreparedNames): Promise<TrackNames> {
  const cached = readNames(prepared.key);
  if (cached) return cached;
  const running = computing.get(prepared.key);
  if (running) return running;
  const version = namesVersion();
  const loading = calculateNames(prepared)
    .then((names) => {
      if (namesVersion() === version) writeNames(prepared.key, names);
      return names;
    })
    .finally(() => computing.delete(prepared.key));
  computing.set(prepared.key, loading);
  return loading;
}

/** The names after community corrections, or null when artist or track is missing. */
export async function names(input: ScrobbleInput): Promise<TrackNames | null> {
  const prepared = prepareNames(input);
  return prepared ? preparedNames(prepared) : null;
}

const NAMES_CONCURRENCY = 8;

/** One result per input, in order, resolving only the distinct name keys in parallel. */
export async function namesMany(inputs: ScrobbleInput[]): Promise<(TrackNames | null)[]> {
  const prepared = inputs.map(prepareNames);
  const found = new Map<string, TrackNames>();
  const seen = new Set<string>();
  const pending: PreparedNames[] = [];
  for (const p of prepared) {
    if (!p || seen.has(p.key)) continue;
    seen.add(p.key);
    const cached = readNames(p.key);
    if (cached) found.set(p.key, cached);
    else pending.push(p);
  }
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const p = pending[next++]!;
      found.set(p.key, await preparedNames(p));
    }
  };
  await Promise.all(Array.from({ length: Math.min(NAMES_CONCURRENCY, pending.length) }, worker));
  return prepared.map((p) => (p ? (found.get(p.key) ?? null) : null));
}

export async function resolve(input: ScrobbleInput): Promise<TrackRef | null> {
  const n = await names(input);
  return n && resolveTrack(n);
}

const paused = async (userId: number) => scrobblesPaused(await repo.scrobblesPausedUntil(userId), now());

type CheckedScrobble = (TrackNames & { playedAt: number }) | { accepted: false; reason: string; trackId?: number };

/** One result per input, in order. */
export async function scrobbleMany(
  userId: number,
  inputs: ScrobbleInput[],
  source = "web",
  locale: Locale = "en",
  checkpoint?: (tx: Tx, accepted: number, results: ScrobbleResult[]) => Promise<void>,
  run: typeof transactRetry = transactRetry,
  announce = true
): Promise<ScrobbleResult[]> {
  const { mayListen } = await import("../access/service");
  let blocked: ErrorKey | null = (await mayListen(userId)) ? null : "permissionDenied";
  // Imports are history the listener asked for, so a pause leaves them alone.
  if (!blocked && source !== "import" && (await paused(userId))) blocked = "scrobblingPaused";
  if (blocked) {
    const results = inputs.map(() => ({ accepted: false as const, reason: tr(locale, `errors.${blocked}`) }));
    if (checkpoint) await run((tx) => checkpoint(tx, 0, results));
    return results;
  }
  if (source !== "import" && inputs.length) {
    const wait = await charge(`scrobble-plays:${userId}`, inputs.length, 5000, 3600);
    if (wait) throw new HttpError(429, "tooManyRequestsTryAgain", wait);
  }
  const refused = (key: ErrorKey, trackId?: number) => ({
    accepted: false as const,
    reason: tr(locale, `errors.${key}`),
    trackId,
  });
  const at = now();
  const checked: CheckedScrobble[] = new Array(inputs.length);
  const pending: { index: number; input: ScrobbleInput; playedAt: number }[] = [];
  inputs.forEach((input, index) => {
    const ts = Math.floor(Number(input.timestamp) || at);
    if (ts > at + SCROBBLE_FUTURE_GRACE) checked[index] = refused("timestampInFuture");
    else if (ts < OLDEST) checked[index] = refused("timestampTooOld");
    else pending.push({ index, input, playedAt: ts });
  });
  const resolved = await namesMany(pending.map((p) => p.input));
  pending.forEach((p, i) => {
    const n = resolved[i];
    checked[p.index] = n ? { ...n, playedAt: p.playedAt } : refused("artistTrackRequired");
  });
  const plays = checked.filter((c): c is TrackNames & { playedAt: number } => "playedAt" in c);
  const resultsOf = (filed: { inserted: boolean; id: number | null } & TrackRef) => {
    if (!filed.inserted) return refused("duplicateScrobble", filed.trackId);
    return {
      accepted: true as const,
      id: filed.id!,
      artistId: filed.artistId,
      trackId: filed.trackId,
      albumId: filed.albumId,
    };
  };
  const inInputOrder = (filed: Parameters<typeof resultsOf>[0][]) => {
    let i = 0;
    return checked.map((c) => ("playedAt" in c ? resultsOf(filed[i++]!) : c));
  };
  const filed = await repo.recordScrobbles(
    userId,
    plays,
    source,
    checkpoint && ((tx, accepted, rows) => checkpoint(tx, accepted, inInputOrder(rows))),
    run
  );
  if (announce && filed.some((r) => r.inserted)) listeningChanged(userId, "scrobbles");
  if (source !== "import" && filed.some((r) => r.inserted)) await scoreQueued(userId);
  return inInputOrder(filed);
}

/** False when artist or track is missing. */
export async function setNowPlaying(userId: number, input: ScrobbleInput): Promise<TrackRef | null> {
  const { mayListen } = await import("../access/service");
  if (!(await mayListen(userId))) return null;
  await throttle(`nowplaying:${userId}`, 120, 60);
  if (await paused(userId)) return resolve(input);
  const ref = await resolve(input);
  if (!ref) return null;
  const sent = Math.round(Number(input.duration));
  const seconds = (sent > 0 && sent <= 86400 && sent) || (await findItem("track", ref.trackId))?.duration || 240;
  await repo.saveNowPlaying(userId, ref, seconds);
  listeningChanged(userId, "nowplaying");
  coverNowPlaying(userId, ref.trackId);
  return ref;
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * One week (Monday to Sunday), calendar month or calendar year in the listener's time zone. `offset` counts back from the
 * current one.
 */
export async function report(userId: number, type: ReportType, offset: number, z: Zone, viewerId = 0): Promise<Report> {
  if (type !== "all") return loadReport(userId, type, offset, z, viewerId);
  const key = `listening-report:all:${userId}:${viewerId}:${z.name ?? z.minutes}`;
  const cached = await getJson<Report>(key);
  if (cached) return cached;
  const result = await loadReport(userId, type, 0, z, viewerId);
  await setJson(key, result, 3 * 60_000);
  return result;
}

async function loadReport(
  userId: number,
  type: ReportType,
  offset: number,
  z: Zone,
  viewerId: number
): Promise<Report> {
  const localNow = localDay(z);
  let start: number;
  let end: number;
  let prevStart: number;
  let keys: string[];
  let labels: string[];
  const days = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => new Date((from + i * 86400) * 1000).toISOString().slice(0, 10));
  if (type === "week") {
    const dow = (localNow.getUTCDay() + 6) % 7;
    const [y, m, d] = [localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate() - dow - 7 * offset];
    const monday = Date.UTC(y, m, d) / 1000;
    start = midnight(z, y, m, d);
    end = midnight(z, y, m, d + 7);
    prevStart = midnight(z, y, m, d - 7);
    keys = days(monday, 7);
    labels = DAYS;
  } else if (type === "month") {
    const y = localNow.getUTCFullYear();
    const m = localNow.getUTCMonth() - offset;
    const first = Date.UTC(y, m, 1) / 1000;
    const next = Date.UTC(y, m + 1, 1) / 1000;
    start = midnight(z, y, m, 1);
    end = midnight(z, y, m + 1, 1);
    prevStart = midnight(z, y, m - 1, 1);
    keys = days(first, Math.round((next - first) / 86400));
    labels = keys.map((k) => String(Number(k.slice(8))));
  } else if (type === "year") {
    const y = localNow.getUTCFullYear() - offset;
    start = midnight(z, y, 0, 1);
    end = midnight(z, y + 1, 0, 1);
    prevStart = midnight(z, y - 1, 0, 1);
    keys = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, "0")}`);
    labels = MONTHS;
  } else {
    start = Math.min((await repo.firstPlayedAt(userId)) ?? now(), now());
    end = now() + 1;
    prevStart = start;
    const first = localDay(z, start);
    const months =
      (localNow.getUTCFullYear() - first.getUTCFullYear()) * 12 + localNow.getUTCMonth() - first.getUTCMonth() + 1;
    keys = Array.from({ length: months }, (_, i) =>
      new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 1)).toISOString().slice(0, 7)
    );
    labels = keys;
  }
  const cur: repo.Scope = { userId, from: start, to: end, viewerId };
  const prev: repo.Scope = { userId, from: prevStart, to: start };
  const clock = await clockOf(z);
  const [bucketRows, hourRows, fresh, totals, previous, listeningSeconds, topArtists, topAlbums, topTracks, tags] =
    await Promise.all([
      repo.series(cur, type === "year" || type === "all" ? "month" : "day", clock),
      repo.series(cur, "hour", clock),
      repo.newArtists(userId, start, end),
      repo.counts(cur),
      type === "all"
        ? Promise.resolve({ playcount: 0, artists: 0, albums: 0, tracks: 0, listeners: 0 })
        : repo.counts(prev),
      repo.listeningSeconds(userId, start, end),
      repo.topArtists(cur, 10),
      repo.topAlbums(cur, 10),
      repo.topTracks(cur, 10),
      repo.playedTags(userId, start, end),
    ]);
  const buckets = new Map(bucketRows.map((r) => [String(r.k), r.c]));
  const hours = new Map(hourRows.map((r) => [Number(r.k), r.c]));
  return {
    type,
    offset: type === "all" ? 0 : offset,
    start,
    end,
    totals,
    previous,
    listeningSeconds,
    buckets: keys.map((k, i) => ({ key: k, label: labels[i], count: buckets.get(k) || 0 })),
    clock: Array.from({ length: 24 }, (_, h) => ({ hour: h, count: hours.get(h) || 0 })),
    topArtists: topArtists.items,
    topAlbums: topAlbums.items,
    topTracks: topTracks.items,
    newArtists: { count: fresh.length, items: fresh.slice(0, 6) },
    tags,
  };
}

/** Days in a row with a scrobble, up to today or yesterday in the viewer's time zone. */
export async function currentStreak(userId: number, z: Zone): Promise<number> {
  const today = localDay(z).toISOString().slice(0, 10);
  const clock = await clockOf(z);
  const key = `streak:${userId}:${clock}:${today}`;
  const cached = await getJson<number>(key);
  if (cached !== null) return cached;
  const streak = await repo.currentStreak(userId, today, clock);
  await setJson(key, streak, 3 * 60_000);
  return streak;
}

const STREAK_CACHE_MS = 3 * 60_000;
type StreakSummary = Awaited<ReturnType<typeof repo.streakSummary>>;

/** All-time streaks walk the listener's whole history, so the result is shared for a few minutes per day. */
async function streakSummary(userId: number, clock: string | number, today: string): Promise<StreakSummary> {
  const key = `streak-summary:${userId}:${clock}:${today}`;
  const cached = await getJson<StreakSummary>(key);
  if (cached) return cached;
  const summary = await repo.streakSummary(userId, clock);
  await setJson(key, summary, STREAK_CACHE_MS);
  return summary;
}

/** Daily scrobbles for one calendar year plus all-time streaks, in the listener's time zone. */
export async function stats(userId: number, offset: number, z: Zone, viewerId = 0): Promise<ListeningStats> {
  const localNow = localDay(z);
  const today = localNow.toISOString().slice(0, 10);
  const year = localNow.getUTCFullYear() - offset;
  const scope: repo.Scope = {
    userId,
    viewerId,
    from: midnight(z, year, 0, 1),
    to: midnight(z, year + 1, 0, 1),
  };
  const clock = await clockOf(z);
  // Pad the UTC bounds so a shifted or repeated local midnight can't drop a play.
  const dayScope = {
    userId,
    from: Date.UTC(year, 0, 0) / 1000,
    to: Date.UTC(year + 1, 0, 2) / 1000,
  };
  const [rows, summary, topArtists] = await Promise.all([
    repo.series(dayScope, "day", clock),
    streakSummary(userId, clock, today),
    repo.topArtists(scope, 10),
  ]);
  const days = rows.map((r) => ({ date: String(r.k), count: r.c })).filter((d) => d.date.startsWith(`${year}-`));
  const plays = days.reduce((sum, d) => sum + d.count, 0);
  const top = plays ? topArtists.items : [];
  return {
    year,
    firstYear: summary.firstYear ?? localNow.getUTCFullYear(),
    today,
    days,
    activeDays: summary.activeDays,
    longestStreak: { days: summary.longestDays, end: summary.longestEnd },
    currentStreak: summary.lastEnd && daysBetween(summary.lastEnd, today) <= 1 ? summary.lastDays : 0,
    topShare: plays ? Math.min(1, top.reduce((sum, a) => sum + a.playcount, 0) / plays) : 0,
  };
}

export async function milestones(userId: number, viewerId = 0): Promise<Milestones> {
  const [total, firsts, milestones] = await Promise.all([
    repo.recentTotal({ userId }),
    repo.firstPlays(userId, viewerId),
    repo.milestonePlays(userId, MILESTONES, viewerId),
  ]);
  const items = milestones.filter((m) => m.n <= total);
  return {
    total,
    items: items.sort((a, b) => b.n - a.n),
    next: MILESTONES.find((n) => n > total) ?? null,
    firsts,
  };
}

const DAY = 86400;
const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** The same week in each earlier year, centred on today minus `offset` weeks. */
export async function blasts(userId: number, offset: number, z: Zone, viewerId = 0): Promise<Blasts> {
  const centre = localDay(z, now() - offset * 7 * DAY);
  const firstPlay = await repo.firstScrobble(userId);
  const firstYear = firstPlay ? localDay(z, firstPlay).getUTCFullYear() : centre.getUTCFullYear();
  const years = [];
  for (let year = centre.getUTCFullYear() - 1; year >= firstYear; year--) years.push(year);
  const [m, d] = [centre.getUTCMonth(), centre.getUTCDate()];
  const found = await repo.blasts(
    userId,
    years.map((year) => ({
      year,
      from: midnight(z, year, m, d - 3),
      to: midnight(z, year, m, d + 4),
    })),
    5,
    viewerId
  );
  const results: Blasts["years"] = years.flatMap((year) => {
    const blast = found.get(year);
    if (!blast) return [];
    const mid = Date.UTC(year, m, d) / 1000;
    return [{ year, from: isoDay(mid - 3 * DAY), to: isoDay(mid + 3 * DAY), ...blast }];
  });
  return { date: isoDay(centre.getTime() / 1000), years: results };
}

/** Keeps an album only when one is named. */
export async function editScrobble(id: number, input: ScrobbleInput): Promise<void> {
  const ref = (await resolve(input)) ?? bad("artistTrackRequired");
  const albumId = clean(input.album) ? ref.albumId : null;
  if (!(await repo.refileScrobble(id, { ...ref, albumId }))) bad("alreadyTrackScrobbledSameTime");
}

/** Names are used as typed (no community corrections). Returns how many plays changed. */
export async function editScrobbles(src: repo.Scrobble, scope: EditScope, input: ScrobbleInput) {
  if (scope === "album" && !src.albumId) bad("scrobbleNoAlbumEdit");
  const artist = clean(input.artist) || bad("artistRequired");
  const track = clean(input.track);
  const album = clean(input.album);
  if (scope === "track" && !track) bad("trackRequired");
  return repo.refileScrobbles(src, { scope, artist, track, album });
}

/** Returns how many were newly loved. */
export async function importLoved(userId: number, list: unknown[], tx?: Tx): Promise<number> {
  const { mayListen } = await import("../access/service");
  if (!(await mayListen(userId, tx))) return 0;
  const entries: { artist: string; track: string; lovedAt: number }[] = [];
  for (const item of list) {
    const t: { artist?: unknown; track?: unknown; timestamp?: unknown } =
      typeof item === "object" && item !== null ? item : {};
    const artist = clean(t.artist);
    const track = clean(t.track);
    if (!artist || !track) continue;
    const fixed = correct(artist, track);
    entries.push({ artist: fixed.artist, track: fixed.track, lovedAt: importLoveTime(t.timestamp) });
  }
  return repo.loveTracks(userId, entries, tx);
}

export async function importListenBrainz(
  userId: number,
  plays: ImportRow[],
  tx: Tx
): Promise<{ accepted: number; latest: number; results: ScrobbleResult[] }> {
  let latest = 0;
  const results = await scrobbleMany(userId, plays, "import", "en", undefined, (write) => write(tx), false);
  if (results.length) {
    const pairs: { mbid: string; trackId: number }[] = [];
    for (const [i, r] of results.entries()) {
      const play = plays[i]!;
      if (r.accepted) latest = Math.max(latest, play.timestamp ?? 0);
      if (r.trackId && play.recordingMbid) pairs.push({ mbid: play.recordingMbid, trackId: r.trackId });
    }
    await saveRecordingMbids(pairs, tx);
  }
  return { accepted: results.filter((r) => r.accepted).length, latest, results };
}

export function importLoveTime(timestamp: unknown) {
  const at = now();
  const ts = Math.floor(Number(timestamp));
  return ts > OLDEST && ts <= at ? ts : at;
}
