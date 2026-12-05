import { lovedBy, withLoved } from "./loved";
import { wantBare, wantCovers } from "../metadata/wanted";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  min,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { playImage, trackImage } from "../catalog/art";
import { union } from "drizzle-orm/pg-core";
import { db, transact, transactRetry, type Conn, type Tx } from "../db/client";
import { localTimestamp, pairsIn, timeBucket, type Bucket } from "../db/dialect";
import { exclusive, getJson, setJson } from "../kv";
import {
  albumFolds,
  albumTracks,
  albums,
  artists,
  importJobs,
  lovedTracks,
  meta,
  nowPlaying as playing,
  scrobbleReceipts,
  scrobbleReceiptRows,
  scrobbles,
  suspicionQueue,
  taggings,
  tags,
  tracks,
  trackArtists,
  userAlbums,
  userArtists,
  userLastScrobbles,
  userTracks,
  users,
} from "../db/schema";
import {
  getOrCreateAlbumTx,
  getOrCreateArtistIdsTx,
  getOrCreateArtistTx,
  getOrCreateTracksTx,
  resolveTrackTx,
  withArtistEvidence,
  type TrackInput,
  type TrackNames,
  type TrackRef,
} from "../catalog/repo";
import { clean, first, norm, now } from "../util";
import { FOREVER } from "./period";
import { SCROBBLE_CHANGE_LOCK } from "./change-lock";
import { lifetimeRecentKey, recentTotals } from "./recent-cache";
import { captureDeleted, finishReceipt, lockReceipts, startReceipt } from "./receipts";
import { chartEligible } from "./ranking";
import { fail, throttle } from "../http";
import { listeningChanged, listeningChangedMany } from "../realtime";
import type {
  CleanupKind,
  CleanupPreview,
  CorrectionExample,
  CorrectionScopePreview,
  Counts,
  ReportComparison,
  EditScope,
  ExportRow,
  FirstPlay,
  Milestone,
  NowPlaying,
  RecentTrack,
  ScopeCounts,
  ScrobblesDeleted,
  SeriesPoint,
  TopAlbum,
  TopArtist,
  TopList,
  TopTrack,
} from "../../shared/listening";

/**
 * Which plays a statistic covers. `viewerId` only decides the `loved` flag on tracks, and `global` ranks by
 * listeners first (site charts) instead of plays first (one person's charts).
 */
export type Scope = {
  userId?: number;
  artistId?: number;
  albumId?: number;
  albumTitle?: string;
  source?: string;
  trackId?: number;
  artistIds?: number[];
  /** Site-wide charts: only plays by artists carrying this tag. */
  tagArtist?: number;
  /** With `artistIds` on site-wide charts: albums and tracks tagged with this tag themselves count too. */
  alsoTagged?: number;
  from?: number;
  to?: number;
  viewerId?: number;
  global?: boolean;
};
type Kind = "artists" | "albums" | "tracks";

// a track counts for every artist on it, lead or credited
const creditedOn = (ids: number[]) =>
  db.select({ id: trackArtists.trackId }).from(trackArtists).where(inArray(trackArtists.artistId, ids));
const playsBy = (ids: number[]) =>
  or(inArray(scrobbles.artistId, ids), sql`${scrobbles.trackId} = ANY(ARRAY${creditedOn(ids)})`)!;
const tracksBy = (ids: number[]) =>
  or(inArray(tracks.artistId, ids), sql`${tracks.id} = ANY(ARRAY${creditedOn(ids)})`)!;

const allTime = (s: Scope) => !s.from && !(s.to && s.to < FOREVER);

const taggedAs = (tagId: number, type: "album" | "track") =>
  db
    .select({ id: taggings.itemId })
    .from(taggings)
    .where(and(eq(taggings.tagId, tagId), eq(taggings.itemType, type)));
const taggedArtists = (tagId: number) =>
  db
    .select({ id: taggings.itemId })
    .from(taggings)
    .where(and(eq(taggings.tagId, tagId), eq(taggings.itemType, "artist")));
const taggedCredits = (tagId: number) =>
  db
    .select({ id: trackArtists.trackId })
    .from(trackArtists)
    .innerJoin(
      taggings,
      and(eq(taggings.itemType, "artist"), eq(taggings.itemId, trackArtists.artistId), eq(taggings.tagId, tagId))
    );
const directly = (s: Scope, type: "album" | "track") =>
  s.alsoTagged
    ? sql`${type === "album" ? albums.id : tracks.id} = ANY(ARRAY${taggedAs(s.alsoTagged, type)})`
    : undefined;

function within(s: Scope, ...more: SQL[]): SQL | undefined {
  const c: SQL[] = [];
  if (s.userId) c.push(eq(scrobbles.userId, s.userId));
  else if (s.global) c.push(inArray(scrobbles.userId, db.select({ id: users.id }).from(users).where(chartEligible())));
  if (s.artistId) c.push(playsBy([s.artistId]));
  if (s.albumId) c.push(eq(scrobbles.albumId, s.albumId));
  if (s.albumTitle) {
    const matching = db
      .select({ id: albums.id })
      .from(albums)
      .where(eq(albums.titleNorm, norm(s.albumTitle)));
    c.push(inArray(scrobbles.albumId, matching));
  }
  if (s.source) c.push(eq(scrobbles.source, s.source));
  if (s.trackId) c.push(eq(scrobbles.trackId, s.trackId));
  if (s.artistIds) c.push(playsBy(s.artistIds));
  if (s.tagArtist)
    c.push(
      or(
        sql`${scrobbles.artistId} = ANY(ARRAY${taggedArtists(s.tagArtist)})`,
        sql`${scrobbles.trackId} = ANY(ARRAY${taggedCredits(s.tagArtist)})`
      )!
    );
  if (s.from) c.push(gte(scrobbles.playedAt, s.from));
  if (s.to && s.to < FOREVER) c.push(lt(scrobbles.playedAt, s.to));
  return and(...c, ...more);
}
const total = async (rows: PromiseLike<{ c: number }[]>) => (await rows)[0]?.c ?? 0;

const artistCols = { id: artists.id, name: artists.name, image: artists.imageId };
const albumCols = {
  id: albums.id,
  title: albums.title,
  image: sql<string | null>`COALESCE(${albums.imageId}, ${artists.imageId})`,
  artist: artists.name,
};
const trackCols = {
  id: tracks.id,
  title: tracks.title,
  duration: tracks.duration,
  artist: artists.name,
  album: albums.title,
  image: trackImage(),
};

const trackColsFor = (viewerId: number | undefined) => ({ ...trackCols, loved: lovedBy(viewerId) });

// counted from the scrobble log: used whenever a time span or a single album or track is involved
const played = count().as("playcount");
const heardBy = countDistinct(scrobbles.userId).as("listeners");
const ranked = (s: Scope) => (s.global ? [desc(heardBy), desc(played)] : [desc(played), desc(heardBy)]);

// site-wide all-time rankings start from the catalogue so imported base totals count alongside local scrobbles
const usesPlayFilters = (s: Scope) => !!s.albumTitle || !!s.source;
const wholeSite = (s: Scope) =>
  !!s.global && !s.userId && !s.albumId && !s.trackId && !usesPlayFilters(s) && allTime(s);
// one listener's all-time ranking comes straight from the running totals
const oneListener = (s: Scope) =>
  !!s.userId && !s.albumId && !s.trackId && !s.artistIds && !usesPlayFilters(s) && allTime(s);

function albumTallies(s: Scope) {
  const ids = s.artistId ? [s.artistId] : s.artistIds;
  const ofArtists =
    ids &&
    db
      .select({ id: albums.id })
      .from(albums)
      .where(or(inArray(albums.artistId, ids), directly(s, "album")));
  return db
    .select({
      k: sql<number>`${userAlbums.albumId}`.as("k"),
      ls: count().as("ls"),
      pc: sql<number>`SUM(${userAlbums.plays})`.as("pc"),
    })
    .from(userAlbums)
    .innerJoin(users, eq(users.id, userAlbums.userId))
    .where(and(chartEligible(), ofArtists && inArray(userAlbums.albumId, ofArtists)))
    .groupBy(userAlbums.albumId)
    .as("x");
}
type Tallies = ReturnType<typeof albumTallies>;
type Base = {
  baseListeners: typeof artists.baseListeners | typeof albums.baseListeners | typeof tracks.baseListeners;
  basePlaycount: typeof artists.basePlaycount | typeof albums.basePlaycount | typeof tracks.basePlaycount;
};

function catalogueTotals(base: Base, x: Pick<Tallies, "pc" | "ls">) {
  return {
    playcount: sql<number>`${base.basePlaycount} + COALESCE(${x.pc}, 0)`.as("playcount"),
    listeners: sql<number>`${base.baseListeners} + COALESCE(${x.ls}, 0)`.as("listeners"),
    hasAny: or(isNotNull(x.pc), gt(base.baseListeners, 0), gt(base.basePlaycount, 0)),
  };
}

function catalogued(base: Base, byArtists: (ids: number[]) => SQL, x: Tallies, s: Scope, direct?: SQL) {
  const ids = s.artistId ? [s.artistId] : s.artistIds;
  const { playcount, listeners, hasAny } = catalogueTotals(base, x);
  return {
    playcount,
    listeners,
    where: and(hasAny, ids && or(byArtists(ids), direct)),
  };
}

async function topArtistsRows(s: Scope, limit = 50, offset = 0, withTotal = true): Promise<TopList<TopArtist>> {
  if (wholeSite(s)) {
    const ids = s.artistId ? [s.artistId] : s.artistIds;
    const x = db
      .select({
        artistId: userArtists.artistId,
        pc: sql<number>`SUM(${userArtists.plays})`.as("pc"),
        ls: count().as("ls"),
      })
      .from(userArtists)
      .innerJoin(users, eq(users.id, userArtists.userId))
      .where(and(chartEligible(), ids && inArray(userArtists.artistId, ids)))
      .groupBy(userArtists.artistId)
      .as("artist_play_totals");
    const { playcount, listeners, hasAny } = catalogueTotals(artists, x);
    const where = and(ids && inArray(artists.id, ids), hasAny);
    const items = db
      .select({ ...artistCols, playcount, listeners })
      .from(artists)
      .leftJoin(x, eq(x.artistId, artists.id))
      .where(where)
      .orderBy(desc(listeners), desc(playcount), artists.name, artists.id)
      .limit(limit)
      .offset(offset);
    const count_ = db.select({ c: count() }).from(artists).leftJoin(x, eq(x.artistId, artists.id)).where(where);
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: rows, total: total_ };
  }
  if (oneListener(s)) {
    const w = and(eq(userArtists.userId, s.userId ?? 0), s.artistId ? eq(userArtists.artistId, s.artistId) : undefined);
    const items = db
      .select({ ...artistCols, playcount: userArtists.plays, listeners: sql<number>`1` })
      .from(userArtists)
      .innerJoin(artists, eq(artists.id, userArtists.artistId))
      .where(w)
      .orderBy(desc(userArtists.plays), userArtists.artistId)
      .limit(limit)
      .offset(offset);
    const count_ = db.select({ c: count() }).from(userArtists).where(w);
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: rows, total: total_ };
  }
  const ids = s.artistId ? [s.artistId] : s.artistIds;
  // Aggregate per track and listener before expanding credits so a play is read once, not once per credited artist.
  const plays = db.$with("artist_plays").as(
    db
      .select({
        trackId: scrobbles.trackId,
        userId: scrobbles.userId,
        artistId: scrobbles.artistId,
        plays: count().as("plays"),
      })
      .from(scrobbles)
      .where(within(s))
      .groupBy(scrobbles.trackId, scrobbles.userId, scrobbles.artistId)
  );
  const credits = sql`lateral (
    select ${plays.artistId}
    union all
    select ${trackArtists.artistId}
    from ${trackArtists}
    where ${trackArtists.trackId} = ${plays.trackId}
  ) as credit(artist_id)`;
  const artistId = sql<number>`credit.artist_id`;
  const mentioned = ids && inArray(artistId, ids);
  const playcount = sql<number>`SUM(${plays.plays})`.as("playcount");
  const heard = countDistinct(plays.userId).as("listeners");
  // The window counts the grouped set before LIMIT, so the page carries its own total instead of rescanning.
  const windowed = sql<number>`count(*) OVER ()::int`.as("total");
  const rows = await db
    .with(plays)
    .select({ ...artistCols, playcount, listeners: heard, total: windowed })
    .from(plays)
    .innerJoin(credits, sql`true`)
    .innerJoin(artists, eq(artists.id, artistId))
    .where(mentioned)
    .groupBy(artists.id)
    .orderBy(...(s.global ? [desc(heard), desc(playcount)] : [desc(playcount), desc(heard)]), artists.name, artists.id)
    .limit(limit)
    .offset(offset);
  const total_ = rows[0]?.total ?? 0;
  return {
    items: rows.map(({ total: _, ...row }) => row),
    // A page past the end has no row to carry the window total.
    total:
      withTotal && !rows.length
        ? await total(
            db
              .with(plays)
              .select({ c: countDistinct(artistId) })
              .from(plays)
              .innerJoin(credits, sql`true`)
              .where(mentioned)
          )
        : withTotal
          ? total_
          : 0,
  };
}

type AlbumWithArtist = TopAlbum & { artistId: number };

async function topAlbumsRows(s: Scope, limit = 50, offset = 0, withTotal = true): Promise<TopList<AlbumWithArtist>> {
  if (wholeSite(s)) {
    const x = albumTallies(s);
    const c = catalogued(albums, (ids) => inArray(albums.artistId, ids), x, s, directly(s, "album"));
    const items = db
      .select({ ...albumCols, artistId: albums.artistId, playcount: c.playcount, listeners: c.listeners })
      .from(albums)
      .innerJoin(artists, eq(artists.id, albums.artistId))
      .leftJoin(x, eq(x.k, albums.id))
      .where(c.where)
      .orderBy(desc(c.listeners), desc(c.playcount), albums.title, albums.id)
      .limit(limit)
      .offset(offset);
    const count_ = db
      .select({ c: count() })
      .from(albums)
      .innerJoin(artists, eq(artists.id, albums.artistId))
      .leftJoin(x, eq(x.k, albums.id))
      .where(c.where);
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: rows, total: total_ };
  }
  if (oneListener(s) && !s.artistId) {
    const userId = s.userId ?? 0;
    const w = and(eq(userAlbums.userId, userId), s.artistId ? eq(albums.artistId, s.artistId) : undefined);
    const items = db
      .select({ ...albumCols, artistId: albums.artistId, playcount: userAlbums.plays, listeners: sql<number>`1` })
      .from(userAlbums)
      .innerJoin(albums, eq(albums.id, userAlbums.albumId))
      .innerJoin(artists, eq(artists.id, albums.artistId))
      .where(w)
      .orderBy(desc(userAlbums.plays), userAlbums.albumId)
      .limit(limit)
      .offset(offset);
    const count_ = s.artistId
      ? db
          .select({ c: count() })
          .from(userAlbums)
          .innerJoin(albums, eq(albums.id, userAlbums.albumId))
          .innerJoin(artists, eq(artists.id, albums.artistId))
          .where(w)
      : db.select({ c: count() }).from(userAlbums).where(eq(userAlbums.userId, userId));
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: rows, total: total_ };
  }
  const w = within(s, isNotNull(scrobbles.albumId));
  const items = db
    .select({ ...albumCols, artistId: albums.artistId, playcount: played, listeners: heardBy })
    .from(scrobbles)
    .innerJoin(albums, eq(albums.id, scrobbles.albumId))
    .innerJoin(artists, eq(artists.id, albums.artistId))
    .where(w)
    .groupBy(albums.id, artists.id)
    .orderBy(...ranked(s), albums.title, albums.id)
    .limit(limit)
    .offset(offset);
  const [rows, total_] = await Promise.all([
    items,
    withTotal
      ? total(
          db
            .select({ c: countDistinct(scrobbles.albumId) })
            .from(scrobbles)
            .where(w)
        )
      : 0,
  ]);
  return { items: rows, total: total_ };
}

async function topTracksRows(s: Scope, limit = 50, offset = 0, withTotal = true): Promise<TopList<TopTrack>> {
  if (wholeSite(s)) {
    const ids = s.artistId ? [s.artistId] : s.artistIds;
    const eligibleTracks =
      ids &&
      union(
        db.select({ id: tracks.id }).from(tracks).where(inArray(tracks.artistId, ids)),
        creditedOn(ids),
        ...(s.alsoTagged ? [taggedAs(s.alsoTagged, "track")] : [])
      );
    // Keep the all-time track chart on catalogue counters; scan only the tallies that need subtracting.
    const excluded = db
      .select({
        trackId: userTracks.trackId,
        plays: sql<number>`SUM(${userTracks.plays})`.as("excluded_plays"),
        listeners: count().as("excluded_listeners"),
      })
      .from(users)
      .innerJoin(userTracks, eq(userTracks.userId, users.id))
      .where(and(not(chartEligible()), eligibleTracks && inArray(userTracks.trackId, eligibleTracks)))
      .groupBy(userTracks.trackId)
      .as("excluded_track_totals");
    const localListeners = sql`${tracks.localListeners} - COALESCE(${excluded.listeners}, 0)`;
    const playcount =
      sql<number>`${tracks.basePlaycount} + ${tracks.localPlaycount} - COALESCE(${excluded.plays}, 0)`.as("playcount");
    const listeners = sql<number>`${tracks.baseListeners} + (${localListeners})`.as("listeners");
    const where = and(
      eligibleTracks && inArray(tracks.id, eligibleTracks),
      or(gt(tracks.baseListeners, 0), gt(tracks.basePlaycount, 0), sql`${localListeners} > 0`)
    );
    const page = db
      .$with("ranked_track_page")
      .as(
        db
          .select({ id: tracks.id, playcount, listeners })
          .from(tracks)
          .leftJoin(excluded, eq(excluded.trackId, tracks.id))
          .where(where)
          .orderBy(desc(listeners), desc(playcount), tracks.title, tracks.id)
          .limit(limit)
          .offset(offset)
      );
    const items = db
      .with(page)
      .select({ ...trackColsFor(s.viewerId), playcount: page.playcount, listeners: page.listeners })
      .from(page)
      .innerJoin(tracks, eq(tracks.id, page.id))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .leftJoin(albums, eq(albums.id, tracks.albumId))
      .orderBy(desc(page.listeners), desc(page.playcount), tracks.title, tracks.id);
    const count_ = db
      .select({ c: count() })
      .from(tracks)
      .leftJoin(excluded, eq(excluded.trackId, tracks.id))
      .where(where);
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: await rows, total: total_ };
  }
  if (oneListener(s)) {
    const userId = s.userId ?? 0;
    const w = and(eq(userTracks.userId, userId), s.artistId ? tracksBy([s.artistId]) : undefined);
    const items = db
      .select({ ...trackColsFor(s.viewerId), playcount: userTracks.plays, listeners: sql<number>`1` })
      .from(userTracks)
      .innerJoin(tracks, eq(tracks.id, userTracks.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .leftJoin(albums, eq(albums.id, tracks.albumId))
      .where(w)
      .orderBy(desc(userTracks.plays), userTracks.trackId)
      .limit(limit)
      .offset(offset);
    const count_ = s.artistId
      ? db.select({ c: count() }).from(userTracks).innerJoin(tracks, eq(tracks.id, userTracks.trackId)).where(w)
      : db.select({ c: count() }).from(userTracks).where(eq(userTracks.userId, userId));
    const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
    return { items: await rows, total: total_ };
  }
  const w = within(s);
  const plays = db
    .$with("window_track_plays")
    .as(
      db
        .select({ trackId: scrobbles.trackId, playcount: played, listeners: heardBy })
        .from(scrobbles)
        .where(w)
        .groupBy(scrobbles.trackId)
    );
  const page = db.$with("window_track_page").as(
    db
      .select({ id: plays.trackId, playcount: plays.playcount, listeners: plays.listeners })
      .from(plays)
      .innerJoin(tracks, eq(tracks.id, plays.trackId))
      .orderBy(
        ...(s.global ? [desc(plays.listeners), desc(plays.playcount)] : [desc(plays.playcount), desc(plays.listeners)]),
        tracks.title,
        tracks.id
      )
      .limit(limit)
      .offset(offset)
  );
  const items = db
    .with(plays, page)
    .select({ ...trackColsFor(s.viewerId), playcount: page.playcount, listeners: page.listeners })
    .from(page)
    .innerJoin(tracks, eq(tracks.id, page.id))
    .innerJoin(artists, eq(artists.id, tracks.artistId))
    .leftJoin(albums, eq(albums.id, tracks.albumId))
    .orderBy(
      ...(s.global ? [desc(page.listeners), desc(page.playcount)] : [desc(page.playcount), desc(page.listeners)]),
      tracks.title,
      tracks.id
    );
  const count_ = db
    .select({ c: countDistinct(scrobbles.trackId) })
    .from(scrobbles)
    .where(w);
  const [rows, total_] = await Promise.all([items, withTotal ? total(count_) : 0]);
  return { items: await rows, total: total_ };
}

export function top(kind: "artists", s: Scope, limit?: number, offset?: number): Promise<TopList<TopArtist>>;
export function top(kind: "albums", s: Scope, limit?: number, offset?: number): Promise<TopList<TopAlbum>>;
export function top(kind: "tracks", s: Scope, limit?: number, offset?: number): Promise<TopList<TopTrack>>;
export function top(
  kind: Kind,
  s: Scope,
  limit?: number,
  offset?: number
): Promise<TopList<TopArtist | TopAlbum | TopTrack>>;
export function top(kind: Kind, s: Scope, limit = 50, offset = 0): Promise<TopList<TopArtist | TopAlbum | TopTrack>> {
  if (kind === "artists") return topArtists(s, limit, offset);
  if (kind === "albums") return topAlbums(s, limit, offset);
  return topTracks(s, limit, offset);
}

// Site charts scan every play and every visitor asks for the same ones, so each is computed at most once a minute
// (shared between processes through Valkey) and a stale copy is served while a fresh one is computed. Only the
// `loved` flag depends on the viewer; it is filled in afterwards.
type SiteList = TopList<TopArtist | TopAlbum | TopTrack>;
type SiteEntry = { at: number; v: Promise<SiteList>; next?: Promise<unknown> };
const siteCache = new Map<string, SiteEntry>();
const SITE_TTL = 60_000;
const SITE_DEPTH = 500;
const SITE_MAX_DEPTH = 5_000;

export function siteTop(kind: "artists", s: Scope, limit?: number, offset?: number): Promise<TopList<TopArtist>>;
export function siteTop(kind: "albums", s: Scope, limit?: number, offset?: number): Promise<TopList<TopAlbum>>;
export function siteTop(kind: "tracks", s: Scope, limit?: number, offset?: number): Promise<TopList<TopTrack>>;
export function siteTop(
  kind: Kind,
  s: Scope,
  limit?: number,
  offset?: number
): Promise<TopList<TopArtist | TopAlbum | TopTrack>>;
export async function siteTop(
  kind: Kind,
  s: Scope,
  limit = 50,
  offset = 0
): Promise<TopList<TopArtist | TopAlbum | TopTrack>> {
  // windows like "the last 7 days" move every second; snap them to the minute so they share one entry
  const from = s.from ? s.from - (s.from % 60) : undefined;
  const to = s.to && s.to < FOREVER ? s.to : undefined;
  const scope = { from, to, global: true };
  // Deeper pages share a cached window of the same chart, so a crawler does not re-run the aggregate per page.
  // Past the cap the page is rare enough to read directly rather than materialize an unbounded list.
  const end = offset + limit;
  const depth = Math.ceil(end / SITE_DEPTH) * SITE_DEPTH;
  const { items, total } =
    depth > SITE_MAX_DEPTH
      ? await top(kind, scope, limit, offset)
      : await cachedSiteTop(kind, scope, Math.max(SITE_DEPTH, depth)).then((list) => ({
          items: list.items.slice(offset, end),
          total: list.total,
        }));
  if (kind !== "tracks" || !s.viewerId || !items.length) return { items, total };
  return { items: await withLoved(items, s.viewerId, "id"), total };
}

const SITE_CACHE_MAX = 500;
function rememberSite(key: string, entry: SiteEntry) {
  siteCache.delete(key);
  siteCache.set(key, entry);
  while (siteCache.size > SITE_CACHE_MAX) {
    const oldest = siteCache.keys().next().value;
    if (oldest === undefined) break;
    siteCache.delete(oldest);
  }
}

async function cachedSiteTop(kind: Kind, scope: Scope, depth = SITE_DEPTH): Promise<SiteList> {
  const key = `v2:${kind}:${depth}:${scope.from ?? ""}:${scope.to ?? ""}`;

  const load = async (): Promise<{ at: number; list: SiteList }> => {
    const cacheKey = `site:${key}`;
    const shared = await getJson<{ at: number; list: SiteList }>(cacheKey);
    if (shared && Date.now() - shared.at < SITE_TTL) return shared;
    const built = await exclusive(`site-top:${key}`, 5 * 60_000, async () => {
      const again = await getJson<{ at: number; list: SiteList }>(cacheKey);
      if (again && Date.now() - again.at < SITE_TTL) return again;
      const fresh = { at: Date.now(), list: await top(kind, scope, depth) };
      await setJson(cacheKey, fresh, 10 * SITE_TTL);
      return fresh;
    });
    if (built) return built;
    if (shared) return shared;
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(100);
      const again = await getJson<{ at: number; list: SiteList }>(cacheKey);
      if (again) return again;
    }
    return { at: Date.now(), list: await top(kind, scope, depth) };
  };

  let hit = siteCache.get(key);
  if (hit) rememberSite(key, hit);
  if (!hit || Date.now() - hit.at > 10 * SITE_TTL) {
    // nothing, or too old to show: fetch it now
    const loading = load();
    const entry: SiteEntry = { at: Date.now(), v: loading.then((r) => r.list) };
    loading.then(
      (r) => {
        entry.at = r.at;
      },
      () => {
        if (siteCache.get(key) === entry) siteCache.delete(key);
      }
    );
    hit = entry;
    rememberSite(key, entry);
  } else if (Date.now() - hit.at > SITE_TTL && !hit.next) {
    // stale: show it, refresh behind it
    const old = hit;
    old.next = load().then(
      (r) => {
        rememberSite(key, { at: r.at, v: Promise.resolve(r.list) });
      },
      () => {
        old.next = undefined;
      }
    );
  }

  return hit.v;
}

const EMPTY = { playcount: 0, listeners: 0, artists: 0, albums: 0, tracks: 0 };
type Counted = Counts & { basePlaycount?: number; baseListeners?: number };

/** Imported base totals ride along in the counter statement instead of taking a query of their own. */
function baseTotals(s: Scope, knownBase?: { l: number; p: number }): SQL {
  if (s.userId || s.artistIds || usesPlayFilters(s) || !allTime(s)) return sql``;
  if (knownBase) return sql`, ${knownBase.p}::int AS "basePlaycount", ${knownBase.l}::int AS "baseListeners"`;
  const columns = (table: typeof artists | typeof albums | typeof tracks, id: number) =>
    sql`, (SELECT ${table.basePlaycount} FROM ${table} WHERE id = ${id})::int AS "basePlaycount",
        (SELECT ${table.baseListeners} FROM ${table} WHERE id = ${id})::int AS "baseListeners"`;
  if (s.trackId) return columns(tracks, s.trackId);
  if (s.albumId) return columns(albums, s.albumId);
  if (s.artistId) return columns(artists, s.artistId);
  return sql``;
}

async function listenerCounts(userId: number): Promise<Counts> {
  // Track plays count each scrobble once, even when it credits multiple artists.
  const [row] = await db.execute<Omit<Counts, "listeners">>(sql`
    SELECT COALESCE(SUM(plays), 0) AS playcount,
      count(*) AS tracks,
      (SELECT count(*) FROM ${userAlbums} WHERE user_id = ${userId}) AS albums,
      (SELECT count(*) FROM ${userArtists} WHERE user_id = ${userId}) AS artists
    FROM ${userTracks}
    WHERE user_id = ${userId}
  `);
  const artists = Number(row!.artists);
  return {
    playcount: Number(row!.playcount),
    listeners: artists > 0 ? 1 : 0,
    artists,
    albums: Number(row!.albums),
    tracks: Number(row!.tracks),
  };
}

/** All-time totals for one artist, from the running totals. */
async function tallied(s: Scope, artistId: number, knownBase?: { l: number; p: number }): Promise<Counts> {
  const mine = (column: SQL) => (s.userId ? sql` AND ${column} = ${s.userId}` : sql``);
  const rows = await db.execute<Counted>(sql`
    SELECT
      (SELECT COALESCE(SUM(plays), 0)::int FROM ${userArtists}
        WHERE artist_id = ${artistId}${mine(sql`${userArtists.userId}`)}) AS playcount,
      (SELECT count(DISTINCT user_id)::int FROM ${userArtists}
        WHERE artist_id = ${artistId}${mine(sql`${userArtists.userId}`)}) AS listeners,
      (SELECT count(DISTINCT artist_id)::int FROM ${userArtists}
        WHERE artist_id = ${artistId}${mine(sql`${userArtists.userId}`)}) AS artists,
      (SELECT count(DISTINCT ua.album_id)::int FROM ${userAlbums} ua
        JOIN ${albums} al ON al.id = ua.album_id
        WHERE al.artist_id = ${artistId}${mine(sql`ua.user_id`)}) AS albums,
      (SELECT count(DISTINCT ut.track_id)::int FROM ${userTracks} ut
        JOIN ${tracks} tr ON tr.id = ut.track_id
        WHERE tr.artist_id = ${artistId}${mine(sql`ut.user_id`)}) AS tracks
      ${baseTotals(s, knownBase)}
  `);
  const row = rows[0];
  if (!row) return EMPTY;
  return {
    playcount: row.playcount + (row.basePlaycount ?? 0),
    listeners: row.listeners + (row.baseListeners ?? 0),
    artists: row.artists,
    albums: row.albums,
    tracks: row.tracks,
  };
}

export function playcount(s: Scope): Promise<number> {
  if (allTime(s) && !s.albumId && !s.trackId && !s.artistIds && !s.tagArtist && !usesPlayFilters(s)) {
    const plays = sql<number>`COALESCE(SUM(plays), 0)`;
    if (s.userId && s.artistId)
      return total(
        db
          .select({ c: plays })
          .from(userArtists)
          .where(and(eq(userArtists.userId, s.userId), eq(userArtists.artistId, s.artistId)))
      );
    if (s.userId) return total(db.select({ c: plays }).from(userTracks).where(eq(userTracks.userId, s.userId)));
    if (s.artistId) return total(db.select({ c: plays }).from(userArtists).where(eq(userArtists.artistId, s.artistId)));
  }
  return total(db.select({ c: count() }).from(scrobbles).where(within(s)));
}

export async function counts(s: Scope, knownBase?: { l: number; p: number }): Promise<Counts> {
  if ((s.userId || s.artistId) && !s.albumId && !s.trackId && !s.artistIds && !usesPlayFilters(s) && allTime(s)) {
    if (!s.artistId) return listenerCounts(s.userId!);
    return tallied(s, s.artistId, knownBase);
  }
  // One scan feeds every counter: totals from the plays, artists from their primary and credited ids.
  const rows = await db.execute<Counted>(sql`
    WITH played AS MATERIALIZED (
      SELECT ${scrobbles.trackId} AS track_id, ${scrobbles.artistId} AS artist_id,
             ${scrobbles.userId} AS user_id, ${scrobbles.albumId} AS album_id
      FROM ${scrobbles}
      WHERE ${within(s)}
    ), totals AS (
      SELECT count(*)::int AS playcount,
             count(DISTINCT user_id)::int AS listeners,
             count(DISTINCT album_id)::int AS albums,
             count(DISTINCT track_id)::int AS tracks
      FROM played
    ), artist_ids AS (
      SELECT artist_id FROM played
      UNION
      SELECT c.artist_id
      FROM (SELECT DISTINCT track_id FROM played) p
      JOIN ${trackArtists} c ON c.track_id = p.track_id
    )
    SELECT totals.*, (SELECT count(*)::int FROM artist_ids) AS artists
      ${baseTotals(s, knownBase)}
    FROM totals
  `);
  const totals = rows[0];
  if (!totals) return EMPTY;
  return {
    playcount: totals.playcount + (totals.basePlaycount ?? 0),
    listeners: totals.listeners + (totals.baseListeners ?? 0),
    artists: totals.artists,
    albums: totals.albums,
    tracks: totals.tracks,
  };
}

const playSummary = { title: tracks.title, artist: artists.name };
const playColumns = {
  ...playSummary,
  id: scrobbles.id,
  playedAt: scrobbles.playedAt,
  album: albums.title,
};

const playArt = { trackId: tracks.id, image: playImage() };
const playAlbum = eq(albums.id, sql`COALESCE(${scrobbles.albumId}, ${tracks.albumId})`);

const playRows = (viewerId?: number) =>
  db
    .select({
      ...playColumns,
      ...playArt,
      duration: tracks.duration,
      user: users.username,
      userImage: users.imageId,
      loved: lovedBy(viewerId),
    })
    .from(scrobbles)
    .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
    .innerJoin(artists, eq(artists.id, scrobbles.artistId))
    .leftJoin(albums, playAlbum)
    .innerJoin(users, eq(users.id, scrobbles.userId));

const recentOrder = [desc(scrobbles.playedAt), desc(scrobbles.id)] as const;

const RECENT_TOTAL_FOR = 60_000;
const RECENT_TOTALS_MAX = 500;

const minuteBucket = (t?: number) => (t ? t - (t % 60) : 0);

const recentTotalKey = (s: Scope) =>
  JSON.stringify([
    s.userId,
    s.artistId,
    s.albumId,
    s.trackId,
    s.artistIds?.join(","),
    s.tagArtist,
    s.albumTitle && norm(s.albumTitle),
    s.source,
    minuteBucket(s.from),
    minuteBucket(s.to),
  ]);

function rememberRecent(key: string, entry: { total: Promise<number>; until: number }) {
  recentTotals.delete(key);
  recentTotals.set(key, entry);
  if (recentTotals.size <= RECENT_TOTALS_MAX) return;
  const now = Date.now();
  for (const [k, v] of recentTotals) {
    if (v.until <= now) recentTotals.delete(k);
  }
  while (recentTotals.size > RECENT_TOTALS_MAX) {
    const oldest = recentTotals.keys().next().value;
    if (oldest === undefined) break;
    recentTotals.delete(oldest);
  }
}

function cachedRecentTotal(key: string, count_: PromiseLike<{ c: number }[]>): Promise<number> {
  const now = Date.now();
  const hit = recentTotals.get(key);
  if (hit && hit.until > now) {
    rememberRecent(key, hit);
    return hit.total;
  }

  const row = total(count_).catch((error) => {
    if (recentTotals.get(key)?.total === row) recentTotals.delete(key);
    throw error;
  });
  rememberRecent(key, { total: row, until: now + RECENT_TOTAL_FOR });
  return row;
}

export function recentTotal(s: Scope): Promise<number> {
  const userId = s.userId;
  const mine = userId && !s.artistId && !s.albumId && !s.trackId && !s.artistIds && !usesPlayFilters(s) && allTime(s);
  return mine
    ? cachedRecentTotal(
        lifetimeRecentKey(userId),
        db
          .select({ c: sql<number>`COALESCE(SUM(${userTracks.plays}), 0)` })
          .from(userTracks)
          .where(eq(userTracks.userId, userId))
      )
    : cachedRecentTotal(recentTotalKey(s), db.select({ c: count() }).from(scrobbles).where(within(s)));
}

export function recentForFeed(s: Scope, limit: number) {
  return db
    .select(playColumns)
    .from(scrobbles)
    .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
    .innerJoin(artists, eq(artists.id, scrobbles.artistId))
    .leftJoin(albums, playAlbum)
    .where(within(s))
    .orderBy(...recentOrder)
    .limit(limit);
}

export async function recentWithArt(s: Scope, limit: number, offset: number) {
  const rows = db
    .select({ ...playColumns, ...playArt })
    .from(scrobbles)
    .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
    .innerJoin(artists, eq(artists.id, scrobbles.artistId))
    .leftJoin(albums, playAlbum)
    .where(within(s))
    .orderBy(...recentOrder)
    .limit(limit)
    .offset(offset);
  const [items, total] = await Promise.all([rows, recentTotal(s)]);
  wantCovers(items, (r) => r.trackId);
  return { items, total };
}

/** The user's `ns`th scrobbles, counting from the oldest. */
export async function milestonePlays(userId: number, ns: number[], viewerId = 0): Promise<Milestone[]> {
  const milestones = [...new Set(ns)].filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  if (!milestones.length) return [];
  const wanted = sql.join(
    milestones.map((n) => sql`${n}::bigint`),
    sql`, `
  );
  const hits = await db.execute<{ id: number; n: number }>(sql`
    WITH ranked AS (
      SELECT ${scrobbles.id} AS id,
             row_number() OVER (ORDER BY ${scrobbles.playedAt}, ${scrobbles.id}) AS rn
      FROM ${scrobbles}
      WHERE ${scrobbles.userId} = ${userId}
    )
    SELECT id, rn::int AS n
    FROM ranked
    WHERE rn <= ${milestones.at(-1)!}::bigint AND rn IN (${wanted})
    ORDER BY rn
  `);
  if (!hits.length) return [];
  const plays = await playRows(viewerId).where(
    inArray(
      scrobbles.id,
      hits.map((h) => h.id)
    )
  );
  const rows = new Map(plays.map((r) => [r.id, r]));
  wantCovers([...rows.values()], (r) => r.trackId);
  return hits.flatMap(({ id, n }) => {
    const track = rows.get(id);
    return track ? [{ n, track }] : [];
  });
}

/** The first scrobble of each of the user's top artists, most played first. */
export async function firstPlays(userId: number, viewerId = 0, limit = 10): Promise<FirstPlay[]> {
  const top = await db.execute<{ scrobbleId: number; plays: number }>(sql`
    WITH top_artists AS (
      SELECT artist_id, plays FROM ${userArtists}
      WHERE user_id = ${userId}
      ORDER BY plays DESC, artist_id
      LIMIT ${limit}
    ), firsts AS (
      SELECT a.artist_id, a.plays, play.id
      FROM top_artists a
      CROSS JOIN LATERAL (
        SELECT candidate.id
        FROM (
          (SELECT s.id, s.played_at FROM ${scrobbles} s
           WHERE s.user_id = ${userId} AND s.artist_id = a.artist_id
           ORDER BY s.played_at, s.id LIMIT 1)
          UNION ALL
          SELECT credited.id, credited.played_at
          FROM ${trackArtists} c
          CROSS JOIN LATERAL (
            SELECT s.id, s.played_at FROM ${scrobbles} s
            WHERE s.user_id = ${userId} AND s.track_id = c.track_id
            ORDER BY s.played_at, s.id LIMIT 1
          ) credited
          WHERE c.artist_id = a.artist_id
        ) candidate
        ORDER BY candidate.played_at, candidate.id
        LIMIT 1
      ) play
    )
    SELECT f.id AS "scrobbleId", f.plays
    FROM firsts f
    ORDER BY f.plays DESC, f.artist_id
  `);
  const ids = top.map((t) => t.scrobbleId);
  if (!ids.length) return [];
  const plays = await playRows(viewerId).where(inArray(scrobbles.id, ids));
  const rows = new Map(plays.map((r) => [r.id, r]));
  wantCovers([...rows.values()], (r) => r.trackId);
  return top.flatMap(({ scrobbleId, plays }) => {
    const track = rows.get(scrobbleId);
    return track ? [{ plays, track }] : [];
  });
}

const activePlay = (userId: number) => and(eq(playing.userId, userId), gt(playing.expiresAt, now()));

export type FriendPlay =
  | { track: { title: string; artist: string; playedAt: number }; nowPlaying: false }
  | { track: { title: string; artist: string }; nowPlaying: true };

/** The same result as friendPlay, in two queries for the whole follow list. */
export async function friendPlays(userIds: number[]): Promise<Map<number, FriendPlay>> {
  const out = new Map<number, FriendPlay>();
  if (!userIds.length) return out;
  const [current, recent] = await Promise.all([
    db
      .select({ userId: playing.userId, ...playSummary })
      .from(playing)
      .innerJoin(tracks, eq(tracks.id, playing.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .where(and(inArray(playing.userId, userIds), gt(playing.expiresAt, now()))),
    db
      .select({ userId: userLastScrobbles.userId, ...playSummary, playedAt: userLastScrobbles.playedAt })
      .from(userLastScrobbles)
      .innerJoin(tracks, eq(tracks.id, userLastScrobbles.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .where(inArray(userLastScrobbles.userId, userIds)),
  ]);
  for (const { userId, ...track } of recent) out.set(userId, { track, nowPlaying: false });
  for (const { userId, ...track } of current) out.set(userId, { track, nowPlaying: true });
  return out;
}

export async function friendPlay(userId: number) {
  const current = await first(
    db
      .select(playSummary)
      .from(playing)
      .innerJoin(tracks, eq(tracks.id, playing.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .where(activePlay(userId))
      .limit(1)
  );
  if (current) return { track: current, nowPlaying: true } as const;

  const track = await first(
    db
      .select({ ...playSummary, playedAt: scrobbles.playedAt })
      .from(scrobbles)
      .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
      .innerJoin(artists, eq(artists.id, scrobbles.artistId))
      .where(eq(scrobbles.userId, userId))
      .orderBy(...recentOrder)
      .limit(1)
  );
  return track ? ({ track, nowPlaying: false } as const) : null;
}

export function nowPlaying(userId: number, viewerId = 0): Promise<NowPlaying | null> {
  return first(
    db
      .select({
        trackId: tracks.id,
        title: tracks.title,
        duration: tracks.duration,
        artist: artists.name,
        album: albums.title,
        image: playImage(),
        startedAt: playing.startedAt,
        loved: lovedBy(viewerId),
      })
      .from(playing)
      .innerJoin(tracks, eq(tracks.id, playing.trackId))
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .leftJoin(albums, eq(albums.id, sql`COALESCE(${playing.albumId}, ${tracks.albumId})`))
      .where(activePlay(userId))
      .limit(1)
  );
}

/** Plays for `seconds` plus a short grace period. */
export async function saveNowPlaying(userId: number, ref: TrackRef, seconds: number): Promise<void> {
  const row = { trackId: ref.trackId, albumId: ref.albumId, startedAt: now(), expiresAt: now() + seconds + 30 };
  await db
    .insert(playing)
    .values({ userId, ...row })
    .onConflictDoUpdate({ target: playing.userId, set: row });
}

/** With `trackId`, only while that track is still the one playing. */
export async function clearNowPlaying(userId: number, trackId?: number): Promise<void> {
  const which =
    trackId === undefined ? eq(playing.userId, userId) : and(eq(playing.userId, userId), eq(playing.trackId, trackId));
  const removed = await db.delete(playing).where(which).returning({ id: playing.userId });
  if (removed.length) listeningChanged(userId, "nowplaying");
}

export async function scrobblesPausedUntil(userId: number): Promise<number | null> {
  const [row] = await db.select({ until: users.scrobblesPausedUntil }).from(users).where(eq(users.id, userId));
  return row?.until ?? null;
}

export async function pauseScrobbles(userId: number, until: number | null): Promise<void> {
  await db.update(users).set({ scrobblesPausedUntil: until }).where(eq(users.id, userId));
}

type NewScrobble = TrackNames & { playedAt: number };
type Filed = TrackRef & { id: number | null; inserted: boolean };

const FIRST_PLAY_TTL = 10 * 60_000;
const FIRST_PLAY_MAX = 5000;
const firstPlayCache = new Map<number, { at: number; playedAt: number }>();

export async function firstPlayedAt(userId: number): Promise<number | null> {
  const hit = firstPlayCache.get(userId);
  if (hit && Date.now() - hit.at < FIRST_PLAY_TTL) {
    firstPlayCache.delete(userId);
    firstPlayCache.set(userId, hit);
    return hit.playedAt;
  }
  const [row] = await db
    .select({ playedAt: scrobbles.playedAt })
    .from(scrobbles)
    .where(eq(scrobbles.userId, userId))
    .orderBy(asc(scrobbles.playedAt))
    .limit(1);
  if (row === undefined) return null;
  firstPlayCache.delete(userId);
  firstPlayCache.set(userId, { at: Date.now(), playedAt: row.playedAt });
  while (firstPlayCache.size > FIRST_PLAY_MAX) {
    const oldest = firstPlayCache.keys().next().value;
    if (oldest === undefined) break;
    firstPlayCache.delete(oldest);
  }
  return row.playedAt;
}

const RESOLVE_BATCH = 1000;
const pairKey = (first: number, second: string) => `${first}:${second}`;
const artistKey = (play: NewScrobble) => `${norm(play.artist)}\n${play.artistMbid ?? ""}`;
const trackKey = (artistId: number, title: string) => pairKey(artistId, norm(title));
const albumKey = (artistId: number, title: string) => pairKey(artistId, norm(title));

function batches<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += RESOLVE_BATCH) out.push(list.slice(i, i + RESOLVE_BATCH));
  return out;
}

const playSeconds = (duration?: number) => {
  const n = Number(duration);
  return Number.isFinite(n) && n > 0 && n <= 86_400 ? Math.round(n) : 0;
};

async function resolvePlayArtists(
  tx: Tx,
  plays: NewScrobble[],
  evidence: Parameters<typeof resolveTrackTx>[2]
): Promise<Map<string, number>> {
  const byKey = new Map<string, number>();
  const plain = new Map<string, string>();
  const mbids = new Map<string, { name: string; mbid: string }>();
  for (const play of plays) {
    const key = artistKey(play);
    if (play.artistMbid) mbids.set(key, { name: play.artist, mbid: play.artistMbid });
    else plain.set(norm(play.artist), play.artist);
  }
  for (const part of batches([...plain])) {
    const ids = await getOrCreateArtistIdsTx(
      tx,
      part.map(([, name]) => name)
    );
    part.forEach(([nameNorm], i) => byKey.set(`${nameNorm}\n`, ids[i]!));
  }
  if (mbids.size) {
    // An id we already hold identifies the artist outright, so one lookup covers the whole batch; only
    // genuinely new artists need the per-artist resolution.
    const known = new Map<string, number>();
    for (const part of batches([...new Set([...mbids.values()].map((v) => v.mbid))])) {
      const rows = await tx
        .select({ id: artists.id, mbid: artists.mbid })
        .from(artists)
        .where(inArray(artists.mbid, part));
      for (const row of rows) if (row.mbid && !known.has(row.mbid)) known.set(row.mbid, row.id);
    }
    for (const [key, { name, mbid }] of mbids) {
      byKey.set(key, known.get(mbid) ?? (await getOrCreateArtistTx(tx, name, mbid, evidence)));
    }
  }
  return byKey;
}

type AlbumWant = { key: string; artistId: number; title: string; titleNorm: string };

async function loadAlbums(tx: Tx, wants: AlbumWant[], byKey: Map<string, number>): Promise<void> {
  for (const part of batches(wants)) {
    // The pairs, not the sets: a batch of 1,000 plays must not read every artist × title combination.
    const pairs = part.map((w) => [w.artistId, w.titleNorm] as const);
    const wanted = new Set(part.map((w) => w.key));
    const found = await tx
      .select({ id: albums.id, artistId: albums.artistId, titleNorm: albums.titleNorm })
      .from(albums)
      .where(pairsIn(albums.artistId, albums.titleNorm, pairs));
    const folded = await tx
      .select({ albumId: albumFolds.albumId, artistId: albumFolds.artistId, titleNorm: albumFolds.titleNorm })
      .from(albumFolds)
      .where(pairsIn(albumFolds.artistId, albumFolds.titleNorm, pairs));
    for (const row of found) {
      const key = pairKey(row.artistId, row.titleNorm);
      if (wanted.has(key)) byKey.set(key, row.id);
    }
    for (const row of folded) {
      const key = pairKey(row.artistId, row.titleNorm);
      if (wanted.has(key) && !byKey.has(key)) byKey.set(key, row.albumId);
    }
  }
}

async function resolvePlayAlbums(
  tx: Tx,
  wants: Map<string, AlbumWant>,
  newAlbums: boolean
): Promise<Map<string, number>> {
  const byKey = new Map<string, number>();
  const all = [...wants.values()];
  await loadAlbums(tx, all, byKey);
  let missing = all.filter((w) => !byKey.has(w.key));
  if (newAlbums && missing.length) {
    for (const part of batches(missing)) {
      const rows = await tx
        .insert(albums)
        .values(
          part.map((w) => ({
            artistId: w.artistId,
            title: clean(w.title),
            titleNorm: w.titleNorm,
            createdAt: now(),
          }))
        )
        .onConflictDoNothing({ target: [albums.artistId, albums.titleNorm] })
        .returning({ id: albums.id, artistId: albums.artistId, titleNorm: albums.titleNorm });
      for (const row of rows) byKey.set(pairKey(row.artistId, row.titleNorm), row.id);
    }
    missing = missing.filter((w) => !byKey.has(w.key));
    if (missing.length) await loadAlbums(tx, missing, byKey);
  }
  return byKey;
}

type TrackWant = {
  key: string;
  artistId: number;
  title: string;
  titleNorm: string;
  duration: number;
  albumId: number | null;
};
type TrackTotals = { id: number; albumId: number | null; duration: number };

async function loadTracks(tx: Tx, wants: TrackWant[], byKey: Map<string, TrackTotals>): Promise<void> {
  for (const part of batches(wants)) {
    const wanted = new Set(part.map((w) => w.key));
    const rows = await tx
      .select({
        id: tracks.id,
        artistId: tracks.artistId,
        titleNorm: tracks.titleNorm,
        albumId: tracks.albumId,
        duration: tracks.duration,
      })
      .from(tracks)
      .where(
        pairsIn(
          tracks.artistId,
          tracks.titleNorm,
          part.map((w) => [w.artistId, w.titleNorm] as const)
        )
      );
    for (const row of rows) {
      const key = pairKey(row.artistId, row.titleNorm);
      if (wanted.has(key)) byKey.set(key, { id: row.id, albumId: row.albumId, duration: row.duration });
    }
  }
}

async function resolvePlayTracks(tx: Tx, wants: Map<string, TrackWant>): Promise<Map<string, TrackTotals>> {
  const byKey = new Map<string, TrackTotals>();
  const all = [...wants.values()];
  await loadTracks(tx, all, byKey);
  let missing = all.filter((w) => !byKey.has(w.key));
  if (missing.length) {
    for (const part of batches(missing)) {
      const rows = await tx
        .insert(tracks)
        .values(
          part.map((w) => ({
            artistId: w.artistId,
            title: clean(w.title),
            titleNorm: w.titleNorm,
            duration: w.duration,
            albumId: w.albumId,
            createdAt: now(),
          }))
        )
        .onConflictDoNothing({ target: [tracks.artistId, tracks.titleNorm] })
        .returning({
          id: tracks.id,
          artistId: tracks.artistId,
          titleNorm: tracks.titleNorm,
          albumId: tracks.albumId,
          duration: tracks.duration,
        });
      for (const row of rows) {
        byKey.set(pairKey(row.artistId, row.titleNorm), {
          id: row.id,
          albumId: row.albumId,
          duration: row.duration,
        });
      }
    }
    missing = missing.filter((w) => !byKey.has(w.key));
    if (missing.length) await loadTracks(tx, missing, byKey);
    if (missing.some((w) => !byKey.has(w.key))) throw new Error("Track disappeared after concurrent creation");
  }
  const updates = all.flatMap((w) => {
    const row = byKey.get(w.key)!;
    return row.duration === 0 && w.duration > 0 ? [{ id: row.id, duration: w.duration }] : [];
  });
  for (const part of batches(updates)) {
    const values = sql.join(
      part.map((u) => sql`(${u.id}::int, ${u.duration}::int)`),
      sql`, `
    );
    await tx.execute(sql`
      UPDATE ${tracks} SET duration = v.duration
      FROM (VALUES ${values}) AS v(id, duration)
      WHERE ${tracks.id} = v.id AND ${tracks.duration} = 0
    `);
  }
  return byKey;
}

const knownAlbum = (row: { albumId: number | null }, albumId: number | null) => albumId ?? row.albumId;

async function linkAlbums(tx: Tx, links: Map<string, { albumId: number; trackId: number }>): Promise<void> {
  if (!links.size) return;
  const all = [...links.values()];
  for (const part of batches(all)) {
    const values = sql.join(
      part.map((l) => sql`(${l.trackId}::int, ${l.albumId}::int)`),
      sql`, `
    );
    await tx.execute(sql`
      UPDATE ${tracks} SET album_id = v.album_id
      FROM (VALUES ${values}) AS v(track_id, album_id)
      WHERE ${tracks.id} = v.track_id AND ${tracks.albumId} IS NULL
    `);
  }
  const albumIds = [...new Set(all.map((l) => l.albumId))];
  const locked = new Set<number>();
  const listed = new Set<string>();
  const next = new Map<number, number>();
  for (const part of batches(albumIds)) {
    const rows = await tx
      .select({ id: albums.id, tracklistLocked: albums.tracklistLocked })
      .from(albums)
      .where(inArray(albums.id, part));
    for (const row of rows) if (row.tracklistLocked) locked.add(row.id);
    // The album's tracklist answers both "already listed" and "next position" in one read.
    const listings = await tx
      .select({ albumId: albumTracks.albumId, trackId: albumTracks.trackId, position: albumTracks.position })
      .from(albumTracks)
      .where(inArray(albumTracks.albumId, part));
    for (const listing of listings) {
      listed.add(`${listing.albumId}:${listing.trackId}`);
      const position = next.get(listing.albumId) ?? 1;
      if (listing.position >= position) next.set(listing.albumId, listing.position + 1);
    }
  }
  const rows: { albumId: number; trackId: number; position: number }[] = [];
  for (const link of all.toSorted((a, b) => a.albumId - b.albumId || a.trackId - b.trackId)) {
    if (locked.has(link.albumId) || listed.has(`${link.albumId}:${link.trackId}`)) continue;
    const position = next.get(link.albumId) ?? 1;
    next.set(link.albumId, position + 1);
    rows.push({ albumId: link.albumId, trackId: link.trackId, position });
  }
  for (const part of batches(rows)) await tx.insert(albumTracks).values(part).onConflictDoNothing();
}

async function resolvePlays(
  tx: Tx,
  plays: NewScrobble[],
  evidence: Parameters<typeof resolveTrackTx>[2],
  newAlbums: boolean
): Promise<TrackRef[]> {
  const artistIds = await resolvePlayArtists(tx, plays, evidence);

  const albumWants = new Map<string, AlbumWant>();
  const trackWants = new Map<string, TrackWant>();
  for (const play of plays) {
    const artistId = artistIds.get(artistKey(play))!;
    if (play.album) {
      const key = albumKey(artistId, play.album);
      albumWants.set(key, { key, artistId, title: play.album, titleNorm: norm(play.album) });
    }
    const keyOfTrack = trackKey(artistId, play.track);
    const duration = playSeconds(play.duration);
    const existing = trackWants.get(keyOfTrack);
    if (!existing) {
      trackWants.set(keyOfTrack, {
        key: keyOfTrack,
        artistId,
        title: play.track,
        titleNorm: norm(play.track),
        duration,
        albumId: null,
      });
    } else if (existing.duration === 0 && duration > 0) {
      existing.duration = duration;
    }
  }
  const resolvedAlbums = await resolvePlayAlbums(tx, albumWants, newAlbums);
  const albumIdOf = (play: NewScrobble): number | null => {
    const artistId = artistIds.get(artistKey(play))!;
    return play.album ? (resolvedAlbums.get(albumKey(artistId, play.album)) ?? null) : null;
  };
  for (const play of plays) {
    const artistId = artistIds.get(artistKey(play))!;
    const want = trackWants.get(trackKey(artistId, play.track))!;
    const albumId = albumIdOf(play);
    if (albumId !== null && want.albumId === null) want.albumId = albumId;
  }
  const resolvedTracks = await resolvePlayTracks(tx, trackWants);

  const links = new Map<string, { albumId: number; trackId: number }>();
  for (const play of plays) {
    const artistId = artistIds.get(artistKey(play))!;
    const track = resolvedTracks.get(trackKey(artistId, play.track))!;
    const albumId = albumIdOf(play);
    if (albumId !== null) links.set(`${albumId}:${track.id}`, { albumId, trackId: track.id });
  }
  await linkAlbums(tx, links);

  const guests = new Map<string, string>();
  for (const play of plays) for (const guest of play.guests ?? []) guests.set(norm(guest), guest);
  if (guests.size) {
    const names = [...guests];
    const ids = await getOrCreateArtistIdsTx(
      tx,
      names.map(([, name]) => name)
    );
    const byName = new Map(names.map(([key], i) => [key, ids[i]!]));
    const credits = new Map<string, { trackId: number; artistId: number; position: number }>();
    for (const play of plays) {
      const lead = artistIds.get(artistKey(play))!;
      const track = resolvedTracks.get(trackKey(lead, play.track))!;
      (play.guests ?? []).forEach((guest, i) => {
        const guestId = byName.get(norm(guest))!;
        if (guestId !== lead) {
          credits.set(`${track.id}:${guestId}`, { trackId: track.id, artistId: guestId, position: i + 1 });
        }
      });
    }
    for (const part of batches([...credits.values()])) await tx.insert(trackArtists).values(part).onConflictDoNothing();
  }

  return plays.map((play) => {
    const artistId = artistIds.get(artistKey(play))!;
    const track = resolvedTracks.get(trackKey(artistId, play.track))!;
    return { artistId, trackId: track.id, albumId: knownAlbum(track, albumIdOf(play)) };
  });
}

/** One entry per play, in order: where it was filed, or null when that play was already recorded. */
export async function recordScrobbles(
  userId: number,
  plays: NewScrobble[],
  source: string,
  checkpoint?: (tx: Tx, accepted: number, filed: Filed[]) => Promise<void>,
  run: typeof transactRetry = transactRetry
): Promise<Filed[]> {
  if (!plays.length && !checkpoint) return [];
  return withArtistEvidence((evidence) =>
    run(async (tx) => {
      if (!plays.length) {
        await checkpoint?.(tx, 0, []);
        return [];
      }
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${SCROBBLE_CHANGE_LOCK})`);
      const refs = await resolvePlays(tx, plays, evidence, source !== "manual");
      // Stage the rows in batches, then trigger tallies once for the whole input instead of per insert statement.
      await tx.execute(sql`
        CREATE TEMP TABLE scrobble_batch (
          ord int NOT NULL, track_id int NOT NULL, artist_id int NOT NULL, album_id int,
          played_at int NOT NULL, sent_artist text, sent_track text, sent_album text
        ) ON COMMIT DROP
      `);
      for (let offset = 0; offset < plays.length; offset += RESOLVE_BATCH) {
        const batch = plays.slice(offset, offset + RESOLVE_BATCH);
        const values = sql.join(
          batch.map((play, i) => {
            const ref = refs[offset + i]!;
            return sql`(${offset + i}::int, ${ref.trackId}::int, ${ref.artistId}::int, ${ref.albumId}::int,
              ${play.playedAt}::int, ${play.artist}, ${play.track}, ${play.album || null})`;
          }),
          sql`, `
        );
        await tx.execute(sql`
          INSERT INTO scrobble_batch
            (ord, track_id, artist_id, album_id, played_at, sent_artist, sent_track, sent_album)
          VALUES ${values}
        `);
      }
      const rows = await tx.execute<{ id: number; trackId: number; playedAt: number }>(sql`
        INSERT INTO ${scrobbles}
          (user_id, track_id, artist_id, album_id, played_at, source, sent_artist, sent_track, sent_album)
        SELECT ${userId}, track_id, artist_id, album_id, played_at, ${source}, sent_artist, sent_track, sent_album
        FROM scrobble_batch
        ORDER BY ord
        ON CONFLICT DO NOTHING
        RETURNING id, track_id AS "trackId", played_at AS "playedAt"
      `);
      // Imports keep whatever timing the old service had, so they are never scored.
      if (source !== "import" && rows.length) {
        await tx
          .insert(suspicionQueue)
          .values(rows.map((row) => ({ scrobbleId: row.id, userId, playedAt: row.playedAt })))
          .onConflictDoNothing();
      }
      const inserted = new Map(rows.map((row) => [`${row.trackId}:${row.playedAt}`, row.id]));
      const out: Filed[] = plays.map((play, i) => {
        const ref = refs[i]!;
        const key = `${ref.trackId}:${play.playedAt}`;
        const id = inserted.get(key) ?? null;
        inserted.delete(key); // Only the first occurrence of a duplicate input is accepted.
        return { id, inserted: id !== null, ...ref };
      });
      // Scrobblers may file a play halfway through it, so recording it must not clear now-playing. The row's TTL
      // (or an explicit stop from the player) owns cleanup.
      await checkpoint?.(tx, out.filter((r) => r.inserted).length, out);
      return out;
    })
  );
}

/** Nonempty buckets, oldest first (or by hour of day). */
export async function series(s: Scope, bucket: Bucket, clock: string | number = 0): Promise<SeriesPoint[]> {
  const k = timeBucket(scrobbles.playedAt, bucket, clock).as("k");
  const grouped = db
    .select({ k, c: count().as("c") })
    .from(scrobbles)
    .where(within(s))
    .groupBy(sql`1`);
  const { from, to } = s;
  if ((bucket !== "day" && bucket !== "month") || !from || !to || to >= FOREVER || !s.userId) {
    return grouped.orderBy(sql`1`);
  }
  if (from >= to) return [];

  const step = bucket === "day" ? "1 day" : "1 month";
  const format = bucket === "day" ? "YYYY-MM-DD" : "YYYY-MM";
  const utc = (seconds: number) => sql`to_timestamp(${seconds}) AT TIME ZONE 'UTC'`;
  const first = typeof clock === "string" ? sql`${utc(from)} - interval '1 day'` : utc(from + clock);
  const last = typeof clock === "string" ? sql`${utc(to - 1)} + interval '1 day'` : utc(to - 1 + clock);
  const start =
    typeof clock === "string"
      ? sql`boundary AT TIME ZONE ${clock}`
      : sql`(boundary - ${clock}::int * interval '1 second') AT TIME ZONE 'UTC'`;
  // If a clock change can move a boundary, a bucket may start twice or not at all.
  const safe =
    typeof clock === "string"
      ? sql`NOT EXISTS (
          SELECT 1 FROM starts
          CROSS JOIN LATERAL (
            SELECT abs(EXTRACT(EPOCH FROM (
              ((utc + interval '25 hours') AT TIME ZONE ${clock})
              - ((utc - interval '25 hours') AT TIME ZONE ${clock}) - interval '50 hours'
            ))) * interval '1 second' AS shift
          ) offsets
          WHERE ((utc + shift) AT TIME ZONE ${clock})
              - ((utc - shift - interval '1 second') AT TIME ZONE ${clock})
              <> 2 * shift + interval '1 second'
        )`
      : sql`true`;
  const filter = within(s, sql`${scrobbles.playedAt} >= ranges.start_at`, sql`${scrobbles.playedAt} < ranges.end_at`);
  return db.execute<SeriesPoint>(sql`
    WITH starts AS MATERIALIZED (
      SELECT boundary, ${start} AS utc
      FROM generate_series(
        date_trunc(${bucket}, ${first}),
        date_trunc(${bucket}, ${last}) + ${step}::interval,
        ${step}::interval
      ) AS boundaries(boundary)
    ), ranges AS (
      SELECT to_char(boundary, ${format}) AS k, extract(epoch FROM utc)::bigint AS start_at,
        lead(extract(epoch FROM utc)::bigint) OVER (ORDER BY boundary) AS end_at
      FROM starts
    ), fast AS (SELECT ${safe} AS enabled)
    SELECT k, c FROM ranges
    CROSS JOIN LATERAL (
      SELECT count(*) AS c FROM ${scrobbles} WHERE ${filter}
    ) AS counts
    WHERE (SELECT enabled FROM fast) AND c > 0
    UNION ALL
    SELECT k, c FROM (${grouped}) AS grouped
    WHERE NOT (SELECT enabled FROM fast)
    ORDER BY k
  `);
}

export async function streakSummary(userId: number, clock: string | number) {
  const local = localTimestamp(scrobbles.playedAt, clock);
  const [summary] = await db.execute<{
    firstYear: number | null;
    activeDays: number;
    longestDays: number;
    longestEnd: string | null;
    lastDays: number;
    lastEnd: string | null;
  }>(sql`
    WITH days AS (
      SELECT DISTINCT (${local})::date AS day
      FROM ${scrobbles}
      WHERE ${scrobbles.userId} = ${userId}
    ), numbered AS (
      SELECT day, day - (row_number() OVER (ORDER BY day))::int AS run
      FROM days
    ), runs AS (
      SELECT min(day) AS start_day, max(day) AS end_day, count(*)::int AS length
      FROM numbered
      GROUP BY run
    ), longest AS (
      SELECT end_day, length FROM runs ORDER BY length DESC, end_day LIMIT 1
    ), latest AS (
      SELECT end_day, length FROM runs ORDER BY end_day DESC LIMIT 1
    )
    SELECT extract(year FROM min(start_day))::int AS "firstYear",
           coalesce(sum(length), 0)::int AS "activeDays",
           coalesce((SELECT length FROM longest), 0) AS "longestDays",
           (SELECT to_char(end_day, 'YYYY-MM-DD') FROM longest) AS "longestEnd",
           coalesce((SELECT length FROM latest), 0) AS "lastDays",
           (SELECT to_char(end_day, 'YYYY-MM-DD') FROM latest) AS "lastEnd"
    FROM runs
  `);
  return summary!;
}

export async function currentStreak(userId: number, today: string, clock: string | number): Promise<number> {
  const day = sql`(${timeBucket(scrobbles.playedAt, "day", clock)})::date`;
  const latest = db
    .select({ day: day.as("day") })
    .from(scrobbles)
    .where(eq(scrobbles.userId, userId))
    .orderBy(desc(scrobbles.playedAt))
    .limit(1);
  const dayStart = (d: SQL) =>
    typeof clock === "string"
      ? sql`EXTRACT(EPOCH FROM ((${d})::timestamp AT TIME ZONE ${clock}))::bigint`
      : sql`(EXTRACT(EPOCH FROM (${d})::timestamp)::bigint - ${clock}::bigint)`;
  // Each probe is an index range on (user_id, played_at); local-day boundaries handle clock changes.
  const [row] = await db.execute<{ count: number }>(sql`
    WITH RECURSIVE streak(day) AS (
      SELECT day FROM (${latest}) AS latest WHERE day >= ${today}::date - 1
      UNION ALL
      SELECT streak.day - 1 FROM streak
      WHERE EXISTS (
        SELECT 1 FROM ${scrobbles}
        WHERE ${scrobbles.userId} = ${userId}
          AND ${scrobbles.playedAt} >= ${dayStart(sql`streak.day - 1`)}
          AND ${scrobbles.playedAt} < ${dayStart(sql`streak.day`)}
      )
    )
    SELECT count(*)::integer AS count FROM streak
  `);
  return row?.count ?? 0;
}

export async function firstScrobble(userId: number): Promise<number | null> {
  const row = await first(
    db
      .select({ t: min(scrobbles.playedAt) })
      .from(scrobbles)
      .where(eq(scrobbles.userId, userId))
  );
  return row?.t ?? null;
}

type BlastSpan = { year: number; from: number; to: number };
type BlastYear = { playcount: number; topArtists: TopArtist[]; topTracks: TopTrack[] };

type BlastRow = {
  kind: "count" | "artist" | "track";
  year: number;
  playcount: number;
  place: number | null;
  id: number | null;
  name: string | null;
  image: string | null;
  title: string | null;
  duration: number | null;
  artist: string | null;
  album: string | null;
  listeners: number | null;
};

/** Every span's playcount and top artists and tracks, ranked per span in one query. */
export async function blasts(
  userId: number,
  spans: BlastSpan[],
  limit = 5,
  viewerId = 0
): Promise<Map<number, BlastYear>> {
  const out = new Map<number, BlastYear>();
  if (!spans.length) return out;
  const values = sql.join(
    spans.map((s) => sql`(${s.year}::int, ${s.from}::bigint, ${s.to}::bigint)`),
    sql`, `
  );
  const rows = await db.execute<BlastRow>(sql`
    WITH spans(year, from_at, to_at) AS (VALUES ${values}),
    plays AS (
      SELECT spans.year, ${scrobbles.id}, ${scrobbles.userId}, ${scrobbles.artistId}, ${scrobbles.trackId}
      FROM spans
      JOIN ${scrobbles} ON ${scrobbles.playedAt} >= spans.from_at AND ${scrobbles.playedAt} < spans.to_at
      WHERE ${scrobbles.userId} = ${userId}
    ),
    totals AS (
      SELECT year, count(*)::int AS playcount FROM plays GROUP BY year
    ),
    artist_plays AS (
      SELECT plays.year, artist.id, artist.name, artist.image_id,
        count(*)::int AS playcount, count(DISTINCT plays.user_id)::int AS listeners
      FROM plays
      JOIN LATERAL (
        SELECT plays.artist_id AS artist_id
        UNION ALL
        SELECT ${trackArtists.artistId} FROM ${trackArtists} WHERE ${trackArtists.trackId} = plays.track_id
      ) credit ON true
      JOIN ${artists} artist ON artist.id = credit.artist_id
      GROUP BY plays.year, artist.id
    ),
    ranked_artists AS (
      SELECT *, (row_number() OVER (
        PARTITION BY year ORDER BY playcount DESC, listeners DESC, name, id
      ))::int AS place
      FROM artist_plays
    ),
    track_plays AS (
      SELECT plays.year, track.id, track.title, track.duration, artist.name AS artist, album.title AS album,
        COALESCE(album.image_id, artist.image_id) AS image,
        count(*)::int AS playcount, count(DISTINCT plays.user_id)::int AS listeners
      FROM plays
      JOIN ${tracks} track ON track.id = plays.track_id
      JOIN ${artists} artist ON artist.id = track.artist_id
      LEFT JOIN ${albums} album ON album.id = track.album_id
      GROUP BY plays.year, track.id, artist.id, album.id
    ),
    ranked_tracks AS (
      SELECT *, (row_number() OVER (
        PARTITION BY year ORDER BY playcount DESC, listeners DESC, title, id
      ))::int AS place
      FROM track_plays
    )
    SELECT 'count' AS kind, totals.year, totals.playcount, NULL::int AS place, NULL::int AS id,
      NULL::text AS name, NULL::text AS image, NULL::text AS title, NULL::int AS duration,
      NULL::text AS artist, NULL::text AS album, NULL::int AS listeners
    FROM totals
    UNION ALL
    SELECT 'artist', year, playcount, place, id, name, image_id, NULL, NULL, NULL, NULL, listeners
    FROM ranked_artists WHERE place <= ${limit}
    UNION ALL
    SELECT 'track', year, playcount, place, id, NULL, image, title, duration, artist, album, listeners
    FROM ranked_tracks WHERE place <= ${limit}
    ORDER BY year DESC, kind, place
  `);
  for (const row of rows) {
    let entry = out.get(row.year);
    if (!entry) {
      entry = { playcount: 0, topArtists: [], topTracks: [] };
      out.set(row.year, entry);
    }
    if (row.kind === "count") entry.playcount = row.playcount;
    else if (row.kind === "artist")
      entry.topArtists.push({
        id: row.id!,
        name: row.name!,
        image: row.image,
        playcount: row.playcount,
        listeners: row.listeners!,
      });
    else
      entry.topTracks.push({
        id: row.id!,
        title: row.title!,
        duration: row.duration!,
        artist: row.artist!,
        album: row.album,
        image: row.image,
        playcount: row.playcount,
        listeners: row.listeners!,
        loved: 0,
      });
  }
  const foundArtists = [...out.values()].flatMap((entry) => entry.topArtists);
  const foundTracks = [...out.values()].flatMap((entry) => entry.topTracks);
  if (viewerId && foundTracks.length) {
    const loved = await withLoved(foundTracks, viewerId, "id");
    foundTracks.forEach((track, i) => (track.loved = loved[i]!.loved));
  }
  if (foundArtists.length) wantBare("artist", foundArtists, (a) => a.id);
  if (foundTracks.length) wantCovers(foundTracks, (t) => t.id);
  return out;
}

/** Most played first. "after" keeps tracks first played since `since`, "before" ones not played since. */
export async function tracksOnlyPlayed(
  userId: number,
  side: "after" | "before",
  since: number,
  limit: number
): Promise<number[]> {
  // The tally already counts the plays, so the history is only probed for the side of `since` that decides the
  // track, through the (track_id, played_at) index, instead of being grouped in full.
  const decided = sql`NOT EXISTS (
    SELECT 1 FROM ${scrobbles}
    WHERE ${scrobbles.userId} = ${userId}
      AND ${scrobbles.trackId} = ${userTracks.trackId}
      AND ${scrobbles.playedAt} ${side === "after" ? sql`<` : sql`>=`} ${since}
  )`;
  const rows = await db
    .select({ id: userTracks.trackId })
    .from(userTracks)
    .where(and(eq(userTracks.userId, userId), side === "before" ? gte(userTracks.plays, 3) : undefined, decided))
    .orderBy(desc(userTracks.plays))
    .limit(limit);
  return rows.map((r) => r.id);
}

const span = (userId: number, from: number, to: number) =>
  and(eq(scrobbles.userId, userId), gte(scrobbles.playedAt, from), lt(scrobbles.playedAt, to));

/** Tracks of unknown length count as three and a half minutes. */
export const listeningSeconds = (userId: number, from: number, to: number): Promise<number> =>
  total(
    db
      .select({
        c: sql<number>`COALESCE(SUM(CASE WHEN ${tracks.duration} > 0 THEN ${tracks.duration} ELSE 210 END), 0)`,
      })
      .from(scrobbles)
      .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
      .where(span(userId, from, to))
  );

/** Artists played in a span and never before it, most played first. */
export async function newArtists(
  userId: number,
  from: number,
  to: number
): Promise<{ name: string; image: string | null; playcount: number }[]> {
  // One grouped first-play lookup over the span's artists, instead of a lateral query per artist.
  return db.execute<{ name: string; image: string | null; playcount: number }>(sql`
    WITH in_span AS (
      SELECT ${scrobbles.artistId} AS artist_id, count(*)::int AS playcount
      FROM ${scrobbles}
      WHERE ${span(userId, from, to)}
      GROUP BY ${scrobbles.artistId}
    ), firsts AS (
      SELECT ${scrobbles.artistId} AS artist_id, min(${scrobbles.playedAt}) AS first_at
      FROM ${scrobbles}
      WHERE ${scrobbles.userId} = ${userId}
        AND ${scrobbles.artistId} IN (SELECT artist_id FROM in_span)
      GROUP BY ${scrobbles.artistId}
    )
    SELECT ${artists.name} AS name, ${artists.imageId} AS image, in_span.playcount
    FROM in_span
    JOIN firsts ON firsts.artist_id = in_span.artist_id
    JOIN ${artists} ON ${artists.id} = in_span.artist_id
    WHERE firsts.first_at >= ${from}
    ORDER BY in_span.playcount DESC
  `);
}

export function artistMovers(userId: number, baseline: [number, number], compared: [number, number]) {
  const ranked = ([from, to]: [number, number]) => sql`
    SELECT ${scrobbles.artistId} AS artist_id,
           rank() OVER (ORDER BY count(*) DESC)::int AS rank
    FROM ${scrobbles}
    WHERE ${span(userId, from, to)}
    GROUP BY ${scrobbles.artistId}
  `;
  return db.execute<ReportComparison["movers"][number]>(sql`
    WITH baseline AS (${ranked(baseline)}), compared AS (${ranked(compared)})
    SELECT ${artists.id} AS id, ${artists.name} AS name,
           baseline.rank AS "baselineRank", compared.rank AS "comparedRank"
    FROM baseline
    JOIN compared USING (artist_id)
    JOIN ${artists} ON ${artists.id} = baseline.artist_id
    WHERE baseline.rank <> compared.rank
    ORDER BY abs(baseline.rank - compared.rank) DESC, compared.rank, ${artists.id}
    LIMIT 10
  `);
}

/** The tags of the artists played in a span, weighted by plays. */
export async function playedTags(
  userId: number,
  from: number,
  to: number,
  limit = 8
): Promise<{ name: string; weight: number }[]> {
  const artistPlays = db
    .select({ artistId: scrobbles.artistId, plays: count().as("plays") })
    .from(scrobbles)
    .where(span(userId, from, to))
    .groupBy(scrobbles.artistId)
    .as("artist_plays");
  const weight = sql`sum(${artistPlays.plays})`.mapWith(Number).as("weight");
  return db
    .select({ name: tags.name, weight })
    .from(artistPlays)
    .innerJoin(taggings, and(eq(taggings.itemType, "artist"), eq(taggings.itemId, artistPlays.artistId)))
    .innerJoin(tags, eq(tags.id, taggings.tagId))
    .groupBy(tags.id)
    .orderBy(desc(weight))
    .limit(limit);
}

const TALLY_REBUILD_USERS = 500;
const TALLY_VERIFY_USERS = 50;
const TALLY_VERIFY_BUDGET = 8 * 60_000;
const TALLY_VERIFY_CURSOR = "tallies_verified_through";

// triggers normally keep the running totals in step with the scrobble log
type TxRunner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

async function rebuildTallies(conn: Conn = db, run: TxRunner = transactRetry): Promise<void> {
  const rows = await conn.execute<{ id: number }>(sql`
    SELECT user_id AS id FROM ${scrobbles}
    UNION SELECT user_id FROM ${userArtists}
    UNION SELECT user_id FROM ${userAlbums}
    UNION SELECT user_id FROM ${userTracks}
    ORDER BY id
  `);
  for (let i = 0; i < rows.length; i += TALLY_REBUILD_USERS) {
    await rebuildTallyUsers(
      rows.slice(i, i + TALLY_REBUILD_USERS).map((row) => row.id),
      run
    );
  }
}

async function rebuildTallyUsers(chunk: number[], run: TxRunner) {
  const users = sql`(${sql.join(
    chunk.map((id) => sql`${id}::int`),
    sql`, `
  )})`;
  await run(async (tx) => {
    // Not every scrobble write takes the change lock, so only a table lock keeps a chunk from racing them; it still
    // lets readers through.
    await tx.execute(sql`LOCK TABLE ${scrobbles}, ${trackArtists} IN SHARE ROW EXCLUSIVE MODE`);
    await tx.delete(userArtists).where(inArray(userArtists.userId, chunk));
    await tx.execute(sql`
        INSERT INTO ${userArtists} (user_id, artist_id, plays)
        SELECT user_id, artist_id, count(*) FROM (
          SELECT user_id, artist_id FROM ${scrobbles} WHERE user_id IN ${users}
          UNION ALL
          SELECT s.user_id, c.artist_id FROM ${scrobbles} s JOIN ${trackArtists} c ON c.track_id = s.track_id
          WHERE s.user_id IN ${users}
        ) AS p GROUP BY user_id, artist_id`);
    await tx.delete(userAlbums).where(inArray(userAlbums.userId, chunk));
    await tx.execute(sql`
        INSERT INTO ${userAlbums} (user_id, album_id, plays)
        SELECT user_id, album_id, count(*) FROM ${scrobbles}
        WHERE user_id IN ${users} AND album_id IS NOT NULL
        GROUP BY user_id, album_id`);
    await tx.delete(userTracks).where(inArray(userTracks.userId, chunk));
    await tx.execute(sql`
        INSERT INTO ${userTracks} (user_id, track_id, plays)
        SELECT user_id, track_id, count(*) FROM ${scrobbles}
        WHERE user_id IN ${users}
        GROUP BY user_id, track_id`);
  });
}

async function tallyDrift(conn: Conn, ids: number[]) {
  return conn.execute<{ id: number }>(sql`
    WITH plays AS MATERIALIZED (
      SELECT user_id, track_id, artist_id, album_id, count(*) AS n
      FROM ${scrobbles}
      WHERE ${inArray(scrobbles.userId, ids)}
      GROUP BY user_id, track_id, artist_id, album_id
    ), artist_plays AS (
      SELECT user_id, artist_id, n FROM plays
      UNION ALL
      SELECT p.user_id, c.artist_id, p.n FROM plays p
      JOIN ${trackArtists} c ON c.track_id = p.track_id
    ), expected AS (
      SELECT 'artist' AS kind, user_id, artist_id AS item_id, sum(n) AS plays
      FROM artist_plays GROUP BY user_id, artist_id
      UNION ALL
      SELECT 'album', user_id, album_id, sum(n)
      FROM plays WHERE album_id IS NOT NULL GROUP BY user_id, album_id
      UNION ALL
      SELECT 'track', user_id, track_id, sum(n)
      FROM plays GROUP BY user_id, track_id
    ), actual AS (
      SELECT 'artist' AS kind, user_id, artist_id AS item_id, plays
      FROM ${userArtists} WHERE ${inArray(userArtists.userId, ids)}
      UNION ALL
      SELECT 'album', user_id, album_id, plays
      FROM ${userAlbums} WHERE ${inArray(userAlbums.userId, ids)}
      UNION ALL
      SELECT 'track', user_id, track_id, plays
      FROM ${userTracks} WHERE ${inArray(userTracks.userId, ids)}
    )
    SELECT DISTINCT user_id AS id
    FROM expected FULL JOIN actual USING (kind, user_id, item_id)
    WHERE expected.plays IS DISTINCT FROM actual.plays
    ORDER BY id
  `);
}

/** Cheap boot check: rebuild only when scrobbles exist but no tally rows were restored with them. */
export async function ensureTallies(): Promise<void> {
  const [row] = await db.execute<{ scrobbles: boolean; tallies: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM ${scrobbles}) AS scrobbles,
           EXISTS (SELECT 1 FROM ${userTracks}) AS tallies
  `);
  if (row?.scrobbles && !row.tallies) await rebuildTallies();
}

/** Full validation and repair, for maintenance runs rather than every boot. */
export async function verifyTallies(conn: Conn = db, run: TxRunner = transactRetry): Promise<void> {
  const [saved] = await conn.select({ value: meta.value }).from(meta).where(eq(meta.key, TALLY_VERIFY_CURSOR));
  let cursor = Number(saved?.value) || 0;
  const until = performance.now() + TALLY_VERIFY_BUDGET;
  while (performance.now() < until) {
    const page = await conn
      .select({ id: users.id })
      .from(users)
      .where(gt(users.id, cursor))
      .orderBy(users.id)
      .limit(TALLY_VERIFY_USERS);
    if (page.length) {
      const drift = await tallyDrift(
        conn,
        page.map(({ id }) => id)
      );
      if (drift.length)
        await rebuildTallyUsers(
          drift.map(({ id }) => id),
          run
        );
    }
    cursor = page.length === TALLY_VERIFY_USERS ? page.at(-1)!.id : 0;
    await conn
      .insert(meta)
      .values({ key: TALLY_VERIFY_CURSOR, value: String(cursor) })
      .onConflictDoUpdate({ target: meta.key, set: { value: String(cursor) } });
    if (!cursor) return;
  }
}

export type Scrobble = typeof scrobbles.$inferSelect;
const own = (userId: number, id: number) => and(eq(scrobbles.id, id), eq(scrobbles.userId, userId));

export const findScrobble = (userId: number, id: number): Promise<Scrobble | null> =>
  first(db.select().from(scrobbles).where(own(userId, id)).limit(1));

export async function deleteScrobble(userId: number, id: number): Promise<boolean> {
  const gone = await db.delete(scrobbles).where(own(userId, id)).returning({ id: scrobbles.id });
  return gone.length > 0;
}

async function deleteWithReceipt(userId: number, match: SQL): Promise<ScrobblesDeleted> {
  return transactRetry(async (tx) => {
    await lockReceipts(tx, userId);
    const receiptId = await startReceipt(tx, userId);
    const deleted = await captureDeleted(
      tx,
      receiptId,
      sql`
      DELETE FROM ${scrobbles} AS play WHERE play.user_id = ${userId} AND ${match}
    `
    );
    return { deleted, receipt: await finishReceipt(tx, receiptId, deleted, deleted) };
  });
}

export function deleteScrobbles(userId: number, ids: number[]): Promise<ScrobblesDeleted> {
  return deleteWithReceipt(
    userId,
    sql`play.id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `
    )})`
  );
}

export function deleteScrobblesBy(userId: number, scope: EditScope, itemId: number): Promise<ScrobblesDeleted> {
  const col = { track: sql`play.track_id`, album: sql`play.album_id`, artist: sql`play.artist_id` }[scope];
  return deleteWithReceipt(userId, sql`${col} = ${itemId}`);
}

type CleanupRange = { from: number; to: number };

// Same track twice inside a minute means a duplicate from a relay, an import or a double scrobble.
const DUPLICATE_WINDOW = 60;
// Last.fm does not scrobble tracks this short, so plays of them are usually import noise.
const SHORT_TRACK = 30;
const CLEANUP_EXAMPLES = 5;
const CLEANUP_BATCH = 1000;

function cleanupIds(userId: number, kind: CleanupKind, range?: CleanupRange): SQL {
  if (kind === "duplicates")
    return sql`
      SELECT dup.id FROM ${scrobbles} AS dup
      WHERE dup.user_id = ${userId} AND EXISTS (
        SELECT 1 FROM ${scrobbles} AS prior
        WHERE prior.user_id = ${userId} AND prior.track_id = dup.track_id
          AND prior.played_at < dup.played_at AND prior.played_at >= dup.played_at - ${DUPLICATE_WINDOW}
      )
    `;
  if (kind === "short")
    return sql`
      SELECT play.id FROM ${scrobbles} AS play
      WHERE play.user_id = ${userId}
        AND play.track_id IN (SELECT id FROM ${tracks} WHERE duration > 0 AND duration < ${SHORT_TRACK})
    `;
  const { from, to } = range!;
  return sql`
    SELECT play.id FROM ${scrobbles} AS play
    WHERE play.user_id = ${userId} AND play.played_at >= ${from} AND play.played_at < ${to}
  `;
}

export async function cleanupPreview(userId: number, kind: CleanupKind, range?: CleanupRange): Promise<CleanupPreview> {
  const ids = cleanupIds(userId, kind, range);
  const [row] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM ${scrobbles} AS play
    WHERE play.user_id = ${userId} AND play.id IN (${ids})
  `);
  const count = row?.count ?? 0;
  if (!count) return { count, examples: [] };
  const examples = await db
    .select({
      id: scrobbles.id,
      track: tracks.title,
      artist: artists.name,
      playedAt: scrobbles.playedAt,
    })
    .from(scrobbles)
    .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
    .innerJoin(artists, eq(artists.id, scrobbles.artistId))
    .where(and(eq(scrobbles.userId, userId), sql`${scrobbles.id} IN (${ids})`))
    .orderBy(desc(scrobbles.playedAt), desc(scrobbles.id))
    .limit(CLEANUP_EXAMPLES);
  return { count, examples };
}

export async function deleteCleanupScrobbles(userId: number, kind: CleanupKind, range?: CleanupRange): Promise<number> {
  // Duplicates go in one statement: a batch boundary must never split a pair and keep a later copy.
  if (kind === "duplicates")
    return transactRetry(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 0`);
      const gone = await tx
        .delete(scrobbles)
        .where(sql`${scrobbles.userId} = ${userId} AND ${scrobbles.id} IN (${cleanupIds(userId, kind)})`);
      return gone.count;
    }, 5);

  let deleted = 0;
  let cursor = 0;
  for (;;) {
    // Keyset paging keeps each scan short even when the range holds millions of plays.
    const batch = await transactRetry(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 0`);
      const ids = tx
        .select({ id: scrobbles.id })
        .from(scrobbles)
        .where(
          sql`${scrobbles.userId} = ${userId} AND ${scrobbles.id} > ${cursor} AND ${scrobbles.id} IN (${cleanupIds(userId, kind, range)})`
        )
        .orderBy(asc(scrobbles.id))
        .limit(CLEANUP_BATCH);
      const gone = await tx.delete(scrobbles).where(inArray(scrobbles.id, ids)).returning({ id: scrobbles.id });
      return gone;
    }, 5);
    deleted += batch.length;
    if (batch.length < CLEANUP_BATCH) return deleted;
    cursor = batch.at(-1)!.id;
  }
}

const CLEAR_BATCH = 500;

export async function deleteAllScrobbles(
  userId: number,
  onDeleted?: (tx: Conn, deleted: number) => Promise<void>
): Promise<number> {
  await transactRetry(async (tx) => {
    await tx
      .update(importJobs)
      .set({ status: "cancelled", updatedAt: now() })
      .where(and(eq(importJobs.userId, userId), inArray(importJobs.status, ["queued", "running"])));
  }, 5);

  let deleted = 0;
  for (;;) {
    const batch = await transactRetry(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 0`);
      await lockReceipts(tx, userId);
      await tx.delete(scrobbleReceipts).where(eq(scrobbleReceipts.userId, userId));
      const ids = tx
        .select({ id: scrobbles.id })
        .from(scrobbles)
        .where(eq(scrobbles.userId, userId))
        .orderBy(asc(scrobbles.playedAt), asc(scrobbles.id))
        .limit(CLEAR_BATCH);
      const result = await tx.delete(scrobbles).where(inArray(scrobbles.id, ids));
      return result.count;
    }, 5);
    deleted += batch;
    if (batch === 0) break;
  }

  if (onDeleted) await transact((tx) => onDeleted(tx, deleted));
  return deleted;
}

/** How many of the listener's plays share this play's track, album and artist. */
export async function scopeCounts(s: Scrobble): Promise<ScopeCounts> {
  // One scan of the listener's plays feeds all three counters.
  const [counts] = await db.execute<ScopeCounts>(sql`
    SELECT count(*) FILTER (WHERE ${scrobbles.trackId} = ${s.trackId})::int AS track,
           ${s.albumId ? sql`count(*) FILTER (WHERE ${scrobbles.albumId} = ${s.albumId})::int` : sql`0`} AS album,
           count(*) FILTER (WHERE ${scrobbles.artistId} = ${s.artistId})::int AS artist
    FROM ${scrobbles}
    WHERE ${scrobbles.userId} = ${s.userId}
  `);
  return counts;
}

function correctionExamples(userId: number, scope: SQL): Promise<CorrectionExample[]> {
  return db
    .select({
      id: scrobbles.id,
      track: tracks.title,
      artist: artists.name,
      album: albums.title,
      playedAt: scrobbles.playedAt,
    })
    .from(scrobbles)
    .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
    .innerJoin(artists, eq(artists.id, scrobbles.artistId))
    .leftJoin(albums, eq(albums.id, scrobbles.albumId))
    .where(and(eq(scrobbles.userId, userId), scope))
    .orderBy(desc(scrobbles.playedAt), desc(scrobbles.id))
    .limit(3);
}

export async function correctionScopePreview(s: Scrobble): Promise<CorrectionScopePreview> {
  const [counts, track, album, artist, sourceAlbum] = await Promise.all([
    scopeCounts(s),
    correctionExamples(s.userId, eq(scrobbles.trackId, s.trackId)),
    s.albumId === null ? [] : correctionExamples(s.userId, eq(scrobbles.albumId, s.albumId)),
    correctionExamples(s.userId, eq(scrobbles.artistId, s.artistId)),
    s.albumId === null
      ? null
      : first(db.select({ title: albums.title }).from(albums).where(eq(albums.id, s.albumId)).limit(1)),
  ]);
  return { ...counts, sourceAlbum: sourceAlbum?.title ?? null, examples: { track, album, artist } };
}

/** False when the listener already has that track at the same second. */
export async function refileScrobble(id: number, ref: TrackRef): Promise<boolean> {
  try {
    await db
      .update(scrobbles)
      .set({ trackId: ref.trackId, artistId: ref.artistId, albumId: ref.albumId })
      .where(eq(scrobbles.id, id));
    return true;
  } catch {
    return false;
  }
}

/** An empty album means none. */
type BulkEdit = { scope: EditScope; artist: string; track: string; album: string };

const REFILE_BATCH_SIZE = 1000;

type RefileTarget = { id: number; trackId: number; albumId: number | null; playedAt: number };

async function applyRefileBatch(tx: Tx, userId: number, artistId: number, targets: RefileTarget[], receiptId: string) {
  const values = sql.join(
    targets.map((r) => sql`(${r.id}::int, ${r.trackId}::int, ${r.albumId}::int, ${r.playedAt}::int)`),
    sql`, `
  );
  const winners = sql`(VALUES ${values}) AS winner(id, track_id, album_id, played_at)`;
  // A corrected play from an earlier batch wins over a later play at the same second.
  const accepted = sql`SELECT winner.* FROM ${winners} JOIN refile_winners USING (track_id, played_at, id)`;
  await tx.execute(sql`
    INSERT INTO refile_winners (id, track_id, played_at)
    SELECT id, track_id, played_at FROM ${winners}
    ON CONFLICT (track_id, played_at) DO NOTHING
  `);
  const removed = await captureDeleted(
    tx,
    receiptId,
    sql`
    WITH discarded AS (
      SELECT play.id FROM (${accepted}) AS winner
      JOIN ${scrobbles} AS play USING (track_id, played_at)
      WHERE play.user_id = ${userId} AND play.id <> winner.id
      UNION ALL
      SELECT winner.id FROM ${winners}
      JOIN refile_winners AS saved USING (track_id, played_at)
      WHERE saved.id <> winner.id
    )
    DELETE FROM ${scrobbles} AS play USING discarded
    WHERE play.id = discarded.id AND play.user_id = ${userId}
  `
  );
  const [updated] = await tx.execute<{ count: number }>(sql`
    WITH originals AS MATERIALIZED (
      SELECT play.id, to_jsonb(play) AS original
      FROM (${accepted}) AS winner JOIN ${scrobbles} AS play ON play.id = winner.id
      WHERE play.user_id = ${userId}
    ), edited AS (
      UPDATE ${scrobbles} AS play
      SET track_id = winner.track_id, artist_id = ${artistId}, album_id = winner.album_id
      FROM (${accepted}) AS winner JOIN originals ON originals.id = winner.id
      WHERE play.user_id = ${userId} AND play.id = winner.id
      RETURNING play.id, play.xmin::text AS version, originals.original
    ), saved AS (
      INSERT INTO ${scrobbleReceiptRows} (receipt_id, scrobble_id, original, edited_version)
      SELECT ${receiptId}, id, original, version FROM edited
      RETURNING 1
    )
    SELECT count(*)::int AS count FROM saved
  `);
  return { changed: updated!.count, removed };
}

/**
 * Applies the same correction to every play of the listener's that shares `src`'s track, album or artist.
 * Returns how many plays were changed. The caller checks that `src` has an album when the scope is "album".
 */
export async function refileScrobbles(src: Scrobble, edit: BulkEdit) {
  let shared: SQL;
  if (edit.scope === "track") shared = eq(scrobbles.trackId, src.trackId);
  else if (edit.scope === "album") shared = eq(scrobbles.albumId, src.albumId ?? 0);
  else shared = eq(scrobbles.artistId, src.artistId);

  return transactRetry(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    await lockReceipts(tx, src.userId);
    const [current] = await tx.select().from(scrobbles).where(own(src.userId, src.id)).for("update");
    if (!current) fail(404, "scrobbleNotFound");
    if (current.trackId !== src.trackId || current.artistId !== src.artistId || current.albumId !== src.albumId) {
      fail(409, "scrobbleEditConflict");
    }
    const receiptId = await startReceipt(tx, src.userId);
    await tx.execute(sql`
      CREATE TEMP TABLE refile_winners (
        id int NOT NULL, track_id int NOT NULL, played_at int NOT NULL,
        PRIMARY KEY (track_id, played_at)
      ) ON COMMIT DROP
    `);
    const artistId = await getOrCreateArtistTx(tx, edit.artist);
    let srcAlbum = "";
    if (src.albumId) {
      const [a] = await tx.select({ title: albums.title }).from(albums).where(eq(albums.id, src.albumId));
      srcAlbum = a?.title || "";
    }
    const albumEdited = norm(edit.album) !== norm(srcAlbum);
    const replaceAlbum = edit.scope === "album" || (edit.scope === "track" && albumEdited);
    const replacement = replaceAlbum && edit.album ? await getOrCreateAlbumTx(tx, artistId, edit.album) : null;

    // Albums that follow the artist move to the corrected one. Resolving them before the locked batches keeps
    // the row-lock window free of catalogue writes.
    const movedAlbums = new Map<number, number>();
    if (!replaceAlbum && artistId !== src.artistId) {
      const moving = await tx
        .selectDistinct({ id: albums.id, title: albums.title })
        .from(scrobbles)
        .innerJoin(albums, eq(albums.id, scrobbles.albumId))
        .where(and(eq(scrobbles.userId, src.userId), shared, eq(albums.artistId, src.artistId)));
      for (const album of moving) movedAlbums.set(album.id, await getOrCreateAlbumTx(tx, artistId, album.title));
    }

    let changed = 0;
    let removed = 0;
    let after: number | undefined;
    const newTracks = new Map<string, number>();
    while (true) {
      const rows = await tx
        .select({
          id: scrobbles.id,
          trackId: scrobbles.trackId,
          albumId: scrobbles.albumId,
          playedAt: scrobbles.playedAt,
          title: tracks.title,
          duration: tracks.duration,
          albumArtistId: albums.artistId,
          albumTitle: albums.title,
        })
        .from(scrobbles)
        .innerJoin(tracks, eq(tracks.id, scrobbles.trackId))
        .leftJoin(albums, eq(albums.id, scrobbles.albumId))
        .where(and(eq(scrobbles.userId, src.userId), shared, after === undefined ? undefined : gt(scrobbles.id, after)))
        .orderBy(asc(scrobbles.id))
        .limit(REFILE_BATCH_SIZE)
        .for("update", { of: scrobbles });
      const last = rows.at(-1);
      if (!last) break;
      after = last.id;

      const winners = new Map<string, RefileTarget>();
      const losers: number[] = [];
      const albumOf = new Map<number, number | null>();
      const pending = new Map<string, TrackInput>();
      for (const r of rows) {
        let albumId = replaceAlbum ? replacement : r.albumId;
        if (!replaceAlbum && r.albumId !== null && r.albumArtistId === src.artistId && artistId !== src.artistId) {
          albumId = movedAlbums.get(r.albumId) ?? (await getOrCreateAlbumTx(tx, artistId, r.albumTitle ?? ""));
          movedAlbums.set(r.albumId, albumId);
        }
        albumOf.set(r.id, albumId);
        const key = `${r.trackId}:${albumId}`;
        if (!newTracks.has(key)) {
          const title = edit.scope === "track" ? edit.track : r.title;
          pending.set(key, { artistId, title, duration: r.duration, albumId });
        }
      }
      const ids = await getOrCreateTracksTx(tx, [...pending.values()]);
      [...pending.keys()].forEach((key, index) => newTracks.set(key, ids[index]!));
      for (const r of rows) {
        const albumId = albumOf.get(r.id)!;
        const trackId = newTracks.get(`${r.trackId}:${albumId}`)!;
        const play = `${trackId}:${r.playedAt}`;
        if (winners.has(play)) losers.push(r.id);
        else winners.set(play, { id: r.id, trackId, albumId, playedAt: r.playedAt });
      }
      if (losers.length) {
        removed += await captureDeleted(
          tx,
          receiptId,
          sql`
          DELETE FROM ${scrobbles} AS play WHERE play.id IN (${sql.join(
            losers.map((id) => sql`${id}`),
            sql`, `
          )})
        `
        );
      }
      const batch = await applyRefileBatch(tx, src.userId, artistId, [...winners.values()], receiptId);
      changed += batch.changed;
      removed += batch.removed;
      if (rows.length < REFILE_BATCH_SIZE) break;
    }
    return { changed, receipt: await finishReceipt(tx, receiptId, changed + removed, removed) };
  });
}

export async function setLoved(userId: number, trackId: number, loved: boolean): Promise<void> {
  await throttle(`love:${userId}`, 300, 3600);
  if (loved) await db.insert(lovedTracks).values({ userId, trackId, createdAt: now() }).onConflictDoNothing();
  else await db.delete(lovedTracks).where(and(eq(lovedTracks.userId, userId), eq(lovedTracks.trackId, trackId)));
}

const LOVE_BATCH = 500;
type LovedEntry = { trackId: number; lovedAt: number };

async function insertLoves(conn: Conn, userId: number, list: LovedEntry[]): Promise<number> {
  let added = 0;
  for (let offset = 0; offset < list.length; offset += LOVE_BATCH) {
    const rows = await conn
      .insert(lovedTracks)
      .values(
        list.slice(offset, offset + LOVE_BATCH).map((t) => ({ userId, trackId: t.trackId, createdAt: t.lovedAt }))
      )
      .onConflictDoNothing()
      .returning({ trackId: lovedTracks.trackId });
    added += rows.length;
  }
  return added;
}

/** Returns how many were not loved already. */
export async function loveTracks(
  userId: number,
  list: { artist: string; track: string; lovedAt: number }[],
  tx?: Tx
): Promise<number> {
  const save = async (tx: Tx) => {
    if (!list.length) return 0;
    const artistIds = await getOrCreateArtistIdsTx(
      tx,
      list.map((t) => t.artist)
    );
    const wants = new Map<string, TrackWant>();
    list.forEach((t, i) => {
      const key = trackKey(artistIds[i]!, t.track);
      if (!wants.has(key)) {
        wants.set(key, {
          key,
          artistId: artistIds[i]!,
          title: t.track,
          titleNorm: norm(t.track),
          duration: 0,
          albumId: null,
        });
      }
    });
    const tracks = await resolvePlayTracks(tx, wants);
    const entries = list.map((t, i) => ({
      trackId: tracks.get(trackKey(artistIds[i]!, t.track))!.id,
      lovedAt: t.lovedAt,
    }));
    return insertLoves(tx, userId, entries);
  };
  return tx ? save(tx) : transact(save);
}

const EXPORT_BATCH = 5000;
type ExportNames = { track: string; artist: string; album: string | null };

async function loadTrackNames(ids: number[], into: Map<number, ExportNames>): Promise<void> {
  for (const part of batches(ids.filter((id) => !into.has(id)))) {
    const rows = await db
      .select({ id: tracks.id, track: tracks.title, artist: artists.name, album: albums.title })
      .from(tracks)
      .innerJoin(artists, eq(artists.id, tracks.artistId))
      .leftJoin(albums, eq(albums.id, tracks.albumId))
      .where(inArray(tracks.id, part));
    for (const row of rows) into.set(row.id, { track: row.track, artist: row.artist, album: row.album });
  }
}

// Histories can be millions of rows, so exports are read in batches, newest first, by (time, id).
export async function* exportScrobbles(
  userId: number,
  { from, before, artist }: { from?: number; before?: number; artist?: string } = {}
): AsyncGenerator<ExportRow[]> {
  const artistId = artist
    ? db
        .select({ id: artists.id })
        .from(artists)
        .where(eq(artists.nameNorm, norm(artist)))
    : undefined;
  const filters = and(
    eq(scrobbles.userId, userId),
    from === undefined ? undefined : sql`${scrobbles.playedAt} >= ${from}::bigint`,
    before === undefined ? undefined : sql`${scrobbles.playedAt} < ${before}::bigint`,
    artistId ? sql`${scrobbles.artistId} = (${artistId})` : undefined
  );
  let after: { at: number; id: number } | null = null;
  const titles = new Map<number, string>();
  const artistNames = new Map<number, string>();
  const albumNames = new Map<number, string | null>();
  for (;;) {
    const rows: { trackId: number; artistId: number; albumId: number | null; timestamp: number; id: number }[] =
      await db
        .select({
          trackId: scrobbles.trackId,
          artistId: scrobbles.artistId,
          albumId: scrobbles.albumId,
          timestamp: scrobbles.playedAt,
          id: scrobbles.id,
        })
        .from(scrobbles)
        .where(
          and(filters, after ? sql`(${scrobbles.playedAt}, ${scrobbles.id}) < (${after.at}, ${after.id})` : undefined)
        )
        .orderBy(desc(scrobbles.playedAt), desc(scrobbles.id))
        .limit(EXPORT_BATCH);
    if (rows.length) {
      const trackIds = [...new Set(rows.map((r) => r.trackId))].filter((id) => !titles.has(id));
      const artistIds = [...new Set(rows.map((r) => r.artistId))].filter((id) => !artistNames.has(id));
      const albumIds = [...new Set(rows.map((r) => r.albumId))].filter(
        (id): id is number => id !== null && !albumNames.has(id)
      );
      await Promise.all([
        (async () => {
          for (const part of batches(trackIds)) {
            const found = await db
              .select({ id: tracks.id, title: tracks.title })
              .from(tracks)
              .where(inArray(tracks.id, part));
            for (const row of found) titles.set(row.id, row.title);
          }
        })(),
        (async () => {
          for (const part of batches(artistIds)) {
            const found = await db
              .select({ id: artists.id, name: artists.name })
              .from(artists)
              .where(inArray(artists.id, part));
            for (const row of found) artistNames.set(row.id, row.name);
          }
        })(),
        (async () => {
          for (const part of batches(albumIds)) {
            const found = await db
              .select({ id: albums.id, title: albums.title })
              .from(albums)
              .where(inArray(albums.id, part));
            for (const row of found) albumNames.set(row.id, row.title);
          }
        })(),
      ]);
      yield rows.map(({ trackId, artistId, albumId, timestamp }) => ({
        artist: artistNames.get(artistId) ?? "",
        album: albumId === null ? null : (albumNames.get(albumId) ?? null),
        track: titles.get(trackId) ?? "",
        timestamp,
      }));
    }
    if (rows.length < EXPORT_BATCH) return;
    const last = rows.at(-1)!;
    after = { at: last.timestamp, id: last.id };
  }
}

export async function* exportLoved(userId: number): AsyncGenerator<ExportRow[]> {
  let after: { at: number; id: number } | null = null;
  const names = new Map<number, ExportNames>();
  for (;;) {
    const rows: { trackId: number; timestamp: number }[] = await db
      .select({ trackId: lovedTracks.trackId, timestamp: lovedTracks.createdAt })
      .from(lovedTracks)
      .where(
        and(
          eq(lovedTracks.userId, userId),
          after ? sql`(${lovedTracks.createdAt}, ${lovedTracks.trackId}) < (${after.at}, ${after.id})` : undefined
        )
      )
      .orderBy(desc(lovedTracks.createdAt), desc(lovedTracks.trackId))
      .limit(EXPORT_BATCH);
    if (rows.length) {
      await loadTrackNames(
        rows.map((r) => r.trackId),
        names
      );
      yield rows.flatMap(({ trackId, timestamp }) => {
        const name = names.get(trackId);
        return name ? [{ ...name, timestamp }] : [];
      });
    }
    if (rows.length < EXPORT_BATCH) return;
    const last = rows.at(-1)!;
    after = { at: last.timestamp, id: last.trackId };
  }
}

const PLAYING_CLEANUP_BATCH = 500;

export async function dropExpiredNowPlaying(): Promise<void> {
  for (;;) {
    const expired = await db.execute<{ userId: number }>(sql`
      WITH oldest AS (
        SELECT user_id FROM ${playing}
        WHERE ${playing.expiresAt} < ${now()}
        ORDER BY ${playing.expiresAt}
        LIMIT ${PLAYING_CLEANUP_BATCH}
      )
      DELETE FROM ${playing} play USING oldest
      WHERE play.user_id = oldest.user_id
      RETURNING play.user_id AS "userId"
    `);
    if (!expired.length) return;
    listeningChangedMany(
      expired.map((row) => row.userId),
      "nowplaying"
    );
    if (expired.length < PLAYING_CLEANUP_BATCH) return;
  }
}

export async function topArtists(s: Scope, limit = 50, offset = 0): Promise<TopList<TopArtist>> {
  const r = await topArtistsRows(s, limit, offset);
  wantBare("artist", r.items, (r) => r.id);
  return r;
}

export async function topArtistsWithoutTotal(s: Scope, limit = 50, offset = 0): Promise<TopArtist[]> {
  const { items } = await topArtistsRows(s, limit, offset, false);
  wantBare("artist", items, (r) => r.id);
  return items;
}

export async function topAlbumsWithoutTotal(s: Scope, limit = 50, offset = 0): Promise<AlbumWithArtist[]> {
  const { items } = await topAlbumsRows(s, limit, offset, false);
  wantBare("album", items, (r) => r.id);
  return items;
}

export async function topAlbums(s: Scope, limit = 50, offset = 0): Promise<TopList<TopAlbum>> {
  const { items, total } = await topAlbumsRows(s, limit, offset);
  wantBare("album", items, (r) => r.id);
  return { items: items.map(({ artistId: _, ...album }) => album), total };
}

export async function topAlbumsByArtist(artistIds: number[], limit = 4): Promise<Map<number, TopAlbum[]>> {
  const byArtist = new Map<number, TopAlbum[]>();
  if (!artistIds.length || limit <= 0) return byArtist;
  const x = db
    .select({ ls: count().as("ls"), pc: sql<number>`SUM(${userAlbums.plays})`.as("pc") })
    .from(userAlbums)
    .where(eq(userAlbums.albumId, albums.id))
    .as("x");
  const { playcount, listeners, hasAny } = catalogueTotals(albums, x);
  const top = db
    .select({
      id: albumCols.id,
      title: albumCols.title,
      image: albumCols.image.as("image"),
      playcount,
      listeners,
    })
    .from(albums)
    .innerJoinLateral(x, sql`true`)
    .where(and(eq(albums.artistId, artists.id), hasAny))
    .orderBy(desc(listeners), desc(playcount), albums.title, albums.id)
    .limit(limit)
    .as("top");
  const rows = await db
    .select({
      artistId: artists.id,
      id: top.id,
      title: top.title,
      image: top.image,
      artist: albumCols.artist,
      playcount: top.playcount,
      listeners: top.listeners,
    })
    .from(artists)
    .innerJoinLateral(top, sql`true`)
    .where(inArray(artists.id, artistIds))
    .orderBy(artists.id, desc(top.listeners), desc(top.playcount), top.title, top.id);
  for (const { artistId, ...album } of wantBare("album", rows, (r) => r.id)) {
    const list = byArtist.get(artistId);
    if (list) list.push(album);
    else byArtist.set(artistId, [album]);
  }
  return byArtist;
}

export async function topTracks(s: Scope, limit = 50, offset = 0): Promise<TopList<TopTrack>> {
  const r = await topTracksRows(s, limit, offset);
  wantCovers(r.items, (r) => r.id);
  return r;
}

export async function topTracksWithoutTotal(s: Scope, limit = 50, offset = 0): Promise<TopTrack[]> {
  const { items } = await topTracksRows(s, limit, offset, false);
  wantCovers(items, (r) => r.id);
  return items;
}

export async function topPage(kind: Kind, s: Scope, limit: number, offset: number, withTotal: boolean) {
  const read = { artists: topArtistsRows, albums: topAlbumsRows, tracks: topTracksRows }[kind];
  const { items, total } = await read(s, limit + 1, offset, withTotal);
  const page: (TopArtist | TopAlbum | TopTrack)[] = items.slice(0, limit);
  if (kind === "tracks") wantCovers(page, (r) => r.id);
  else wantBare(kind === "artists" ? "artist" : "album", page, (r) => r.id);
  return { items: page, total: withTotal ? total : undefined, more: items.length > limit };
}

export async function recent(s: Scope, limit = 50, offset = 0): Promise<TopList<RecentTrack>> {
  const rows = playRows(s.viewerId)
    .where(within(s))
    .orderBy(...recentOrder)
    .limit(limit)
    .offset(offset);
  const [items, total] = await Promise.all([rows, recentTotal(s)]);
  wantCovers(items, (r) => r.trackId);
  return { items, total };
}

export async function recentPage(s: Scope, limit: number, offset: number, cursor?: { playedAt: number; id: number }) {
  const before = cursor && sql`(${scrobbles.playedAt}, ${scrobbles.id}) < (${cursor.playedAt}, ${cursor.id})`;
  const [rows, total] = await Promise.all([
    playRows(s.viewerId)
      .where(cursor ? within(s, before!) : within(s))
      .orderBy(...recentOrder)
      .limit(limit + 1)
      .offset(cursor ? 0 : offset),
    cursor ? undefined : recentTotal(s),
  ]);
  const items = rows.slice(0, limit);
  wantCovers(items, (r) => r.trackId);
  const last = items.at(-1);
  return { items, total, before: last && rows.length > limit ? `${last.playedAt},${last.id}` : undefined };
}

export async function recentPlay(userId: number, id: number, viewerId?: number): Promise<TopList<RecentTrack>> {
  const items = await playRows(viewerId).where(own(userId, id));
  wantCovers(items, (r) => r.trackId);
  return { items, total: items.length };
}
