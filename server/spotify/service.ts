// Spotify caps development-mode apps at a few users, so each listener links their own app with PKCE.
import { createHash } from "node:crypto";
import { scrobbleMany, setNowPlaying, type ScrobbleInput } from "../listening/service";
import { attempt, exclusive, getJson, getManyJson, setJson, takeJson } from "../kv";
import { asObject, now, rid } from "../util";
import * as Sentry from "@sentry/bun";
import * as repo from "./repo";
import { clearNowPlaying } from "../listening/repo";
import { seal, unseal } from "../seal";
import { groupOf, pace, quotaSnapshot, QuotaStoreUnavailable, refused, reserve, spent, type Group } from "./quota";
import {
  invalidatePlayback,
  isPlaybackCurrent,
  mirroredKey,
  PlaybackCache,
  playbackGeneration,
  type Fetched,
} from "./playback";
import { spotifyFetch, type SpotifyMethod } from "./request";
import { logger } from "../../shared/log";
import type {
  SpotifyCheck,
  SpotifyDiagnostics,
  SpotifyLink,
  SpotifyNow,
  SpotifyStatus,
  SpotifySynced,
} from "../../shared/spotify";

const log = logger("spotify");

const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";
const SCOPES = "user-read-recently-played user-read-currently-playing";
// only asked for when the listener wants in-browser playback, since it needs Premium
const PLAY_SCOPES = "streaming user-read-email user-read-private user-modify-playback-state";
// recentAt and playingAt hold when each poll is next due; both slow down once nothing has played for a while
const RECENT_EVERY = 5 * 60;
const IDLE_RECENT_EVERY = 30 * 60;
const PLAYING_EVERY = 60;
const IDLE_PLAYING_EVERY = 4 * 60;
const IDLE_AFTER = 10 * 60;
const QUIET_AFTER = 30 * 60;
const PENDING_FOR = 10 * 60;

const canPlay = (link: repo.Link) => !link.broken && link.scopes.split(" ").includes("streaming");

export const validClientId = (id: string) => /^[0-9a-f]{32}$/i.test(id);

/** Spotify said no for good (access revoked, app deleted): the link is marked broken and polling stops. */
class Revoked extends Error {}
class Slowed extends Error {
  constructor(readonly reason: "cooldown" | "budget" | "rateLimited" = "cooldown") {
    super(reason);
  }
}
class Unavailable extends Slowed {}
class Stale extends Error {}

// rate limits apply per Spotify app and endpoint group, so each is paused separately
const pauseKey = (clientId: string, group: Group) => `spotify-pause:${group}:${clientId}`;
const pausing = new Map<string, number>();
const restingUntil = (clientId: string, group: Group) => getJson<number>(pauseKey(clientId, group));
const strikeKey = (clientId: string) => `spotify-strikes:${clientId}`;
const activeKey = (userId: number) => `spotify-active:${userId}`;
const WORKER = "spotify:worker-status";
const checkKey = (link: repo.Link, kind: "recent" | "playing") =>
  `spotify:check:${kind}:${link.userId}:${link.createdAt}`;
const saveCheck = (link: repo.Link, kind: "recent" | "playing", check: SpotifyCheck) =>
  setJson(checkKey(link, kind), check, 7 * 86400_000);

function checkFailure(error: unknown): SpotifyCheck["result"] {
  if (error instanceof QuotaStoreUnavailable) return "quotaStoreUnavailable";
  if (error instanceof Stale) return "superseded";
  if (error instanceof Revoked) return "revoked";
  if (error instanceof Unavailable) return "unavailable";
  if (error instanceof Slowed) return error.reason;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "failed";
}

const MAX_REST = 3600;
const LINK_LOCK_TTL = 30_000;
const LINK_LOCK_WAIT = 15_000;
const TICK_WORKERS = 4;

/** Relinking waits for an import's write, while an import that loses the race discards its fetched plays. */
async function withLinkLock<T>(userId: number, job: () => Promise<T>, wait = false): Promise<T | null> {
  const until = Date.now() + (wait ? LINK_LOCK_WAIT : 0);
  for (;;) {
    const result = await exclusive(`spotify-link:${userId}`, LINK_LOCK_TTL, async () => ({ value: await job() }));
    if (result) return result.value;
    if (Date.now() >= until) return null;
    await Bun.sleep(50);
  }
}

async function verifiedLink(link: repo.Link): Promise<repo.Link | null> {
  const current = await repo.findLink(link.userId);
  return repo.sameLink(link, current) ? current : null;
}

/**
 * Rests the app for at least 30s, 1m, 2m ... for repeat 429s within the hour, and as long as Retry-After asks up to an
 * hour. Only an exhausted daily quota gets its full wait: other long waits have been followed by answers within minutes.
 */
async function slowDown(clientId: string, group: Group, asked: number, reason: string, path: string) {
  const strikes = ((await getJson<number>(strikeKey(clientId))) ?? 0) + 1;
  const backoff = Math.max(asked, 30 * 2 ** (strikes - 1));
  const seconds = reason === "QUOTA_EXCEEDED" ? Math.max(asked, MAX_REST) : Math.min(MAX_REST, backoff);
  await setJson(strikeKey(clientId), strikes, MAX_REST * 1000);
  await setJson(pauseKey(clientId, group), now() + seconds, seconds * 1000);
  log.warn("Spotify app refused a request", {
    app: clientId.slice(0, 6),
    path: path.split("?")[0],
    reason: reason || "no reason",
    retryAfter: asked,
    group,
    restingFor: seconds,
    strike: strikes,
  });
}

/** When the next poll is due: sooner while the listener is playing, later as the app's daily allowance runs low. */
async function nextPoll(
  link: repo.Link,
  every: number,
  idleEvery: number,
  idleAfter: number,
  check?: SpotifyCheck
): Promise<number> {
  const active = await getJson<number>(activeKey(link.userId));
  const base = active !== null && now() - active < idleAfter ? every : idleEvery;
  const jitter = 0.85 + Math.random() * 0.3;
  const multiplier = await pace(link.clientId, "player");
  if (check) {
    check.baseSeconds = base;
    check.pace = multiplier;
  }
  return now() + Math.round(base * multiplier * jitter);
}

const markActive = (userId: number) => setJson(activeKey(userId), now(), 3600_000);

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const numOr = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const b64url = (b: Buffer) => b.toString("base64url");

/** Null when this site has no address Spotify would accept. */
export function redirectFor(req: Request): string | null {
  if (process.env.SPOTIFY_REDIRECT_URI) return process.env.SPOTIFY_REDIRECT_URI;
  const u = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto") || u.protocol.replace(":", "");
  const host = req.headers.get("host") || u.host;
  const name = host.replace(/:\d+$/, "");
  // Spotify refuses plain http, and "localhost" too
  if (proto !== "https" && name !== "127.0.0.1" && name !== "[::1]") return null;
  return `${proto}://${host}/api/spotify/callback`;
}

export async function connectUrl(
  userId: number,
  clientId: string,
  redirectUri: string,
  origin: string,
  playback = false
): Promise<string> {
  const state = rid(16);
  const verifier = b64url(Buffer.from(crypto.getRandomValues(new Uint8Array(48))));
  await repo.savePending({ state, userId, clientId, verifier, redirectUri, origin, createdAt: now() });
  const q = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    scope: playback ? `${SCOPES} ${PLAY_SCOPES}` : SCOPES,
    code_challenge_method: "S256",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
  });
  return `${ACCOUNTS}/authorize?${q}`;
}

type Tokens = { access: string; refresh: string; expiresIn: number; scope: string };

async function tokenRequest(clientId: string, params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, ...params }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = asObject(await res.json().catch(() => null));
  const error = str(data?.error);
  if (res.status === 400 && error === "invalid_grant")
    throw new Revoked("Spotify access was withdrawn. Connect again to resume.");
  if (error === "invalid_client") {
    throw new Revoked(
      "Spotify no longer recognises your app's client ID. Check the app on Spotify's dashboard, then connect again."
    );
  }
  if (!res.ok || !data || !str(data.access_token)) throw new Error(`Spotify token request failed (${res.status})`);
  return {
    access: str(data.access_token),
    refresh: str(data.refresh_token),
    expiresIn: numOr(data.expires_in, 3600),
    scope: str(data.scope),
  };
}

type Outcome = "connected" | "denied" | "expired" | "failed" | "forbidden";

/**
 * A reply through a relay on another address arrives without the session cookie, so the browser is sent on,
 * once, to the callback on the address the listener started from. Null when it can finish here.
 */
export async function callbackHop(viewerId: number | null, q: URLSearchParams): Promise<string | null> {
  if (q.get("hop")) return null;
  const pending = await repo.findPending(q.get("state") || "");
  if (!pending || !pending.origin || pending.userId === viewerId) return null;
  const next = new URLSearchParams(q);
  next.set("hop", "1");
  return `${pending.origin}/api/spotify/callback?${next}`;
}

type Answered = { userId: number; outcome: Outcome | null };
const answerKey = (state: string) => `spotify-answer:${state}`;

export async function finishConnect(viewerId: number | null, q: URLSearchParams): Promise<Outcome> {
  const state = q.get("state") || "";
  const pending = await repo.takePending(state);
  if (!pending) return viewerId === null ? "expired" : repeatedAnswer(viewerId, state);
  if (pending.createdAt < now() - PENDING_FOR || pending.userId !== viewerId) return "expired";
  await setJson(answerKey(state), { userId: pending.userId, outcome: null }, PENDING_FOR * 1000);
  const outcome = await exchangeCode(pending, q);
  await setJson(answerKey(state), { userId: pending.userId, outcome }, PENDING_FOR * 1000);
  return outcome;
}

/** A repeated callback (a double click, a retried navigation) gets the first one's answer once it has one. */
async function repeatedAnswer(viewerId: number, state: string): Promise<Outcome> {
  for (let tries = 0; tries < 60; tries++) {
    const seen = await getJson<Answered>(answerKey(state));
    if (!seen || seen.userId !== viewerId) return "expired";
    if (seen.outcome) return seen.outcome;
    await Bun.sleep(500);
  }
  return "expired";
}

async function exchangeCode(pending: repo.PendingAuth, q: URLSearchParams): Promise<Outcome> {
  if (q.get("error")) return "denied";
  try {
    const t = await tokenRequest(pending.clientId, {
      grant_type: "authorization_code",
      code: q.get("code") || "",
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
    });
    const res = await fetch(`${API}/me`, {
      headers: { Authorization: `Bearer ${t.access}` },
      signal: AbortSignal.timeout(15_000),
    });
    // the Spotify account is not on the app's user list
    if (res.status === 403) return "forbidden";
    const me = asObject(await res.json().catch(() => null));
    if (!res.ok || !me || !str(me.id)) return "failed";
    const link = await withLinkLock(
      pending.userId,
      async () => {
        const saved = await repo.saveLink({
          userId: pending.userId,
          clientId: pending.clientId,
          spotifyId: str(me.id),
          displayName: str(me.display_name) || str(me.id),
          accessToken: seal(t.access),
          refreshToken: seal(t.refresh),
          expiresAt: now() + t.expiresIn,
          cursor: 0,
          recentBefore: null,
          recentHead: null,
          recentAt: 0,
          playingAt: 0,
          importedAt: null,
          recentSuccessAt: null,
          recentErrorAt: null,
          imported: 0,
          broken: null,
          scopes: t.scope,
          createdAt: now(),
        });
        await invalidateCurrentPlayback(pending.userId);
        return saved;
      },
      true
    );
    if (!link) return "failed";
    importRecent(link).catch((e) => {
      log.error("Could not import recent Spotify plays", { userId: link.userId, error: e });
      Sentry.captureException(e);
    });
    return "connected";
  } catch (e) {
    log.error("Spotify sign-in failed", { userId: pending.userId, app: pending.clientId.slice(0, 6), error: e });
    Sentry.captureException(e);
    return "failed";
  }
}

const refreshing = new Map<string, Promise<{ token: string; link: repo.Link }>>();

async function refreshAccessToken(link: repo.Link, force: boolean) {
  // Spotify rotates refresh tokens for PKCE sign-ins, so two refreshes at once would leave one holding a spent
  // token: one refresh per link at a time, each starting from the stored row in case another just refreshed it
  for (let tries = 0; tries <= 8; tries++) {
    const result = await exclusive(`spotify-refresh:${link.userId}`, 20_000, async () => {
      const stored = await repo.findLink(link.userId);
      if (!stored) throw new Revoked("Connect Spotify again to resume importing.");
      if (!repo.sameLink(link, stored)) throw new Stale();
      const fresher = stored.expiresAt > link.expiresAt;
      const cur = unseal(stored.accessToken);
      if (cur && (!force || fresher) && stored.expiresAt > now() + 60) return { token: cur, link: stored };
      const refresh = unseal(stored.refreshToken);
      if (!refresh || !stored.clientId) throw new Revoked("Connect Spotify again to resume importing.");
      const t = await tokenRequest(stored.clientId, { grant_type: "refresh_token", refresh_token: refresh });
      const values = {
        accessToken: seal(t.access),
        refreshToken: t.refresh ? seal(t.refresh) : stored.refreshToken,
        expiresAt: now() + t.expiresIn,
        scopes: t.scope || stored.scopes,
      };
      const updated = await repo.updateLink(stored, values);
      if (!updated) throw new Stale();
      return { token: t.access, link: { ...stored, ...values } };
    });
    if (result !== null) return result;
    if (tries < 8) await Bun.sleep(250);
  }
  throw new Slowed();
}

async function accessToken(link: repo.Link, force = false): Promise<string> {
  const current = unseal(link.accessToken);
  if (current && !force && link.expiresAt > now() + 60) return current;
  const key = `${link.userId}:${playbackGeneration(link)}:${force}`;
  let pending = refreshing.get(key);
  if (!pending) {
    pending = refreshAccessToken(link, force).finally(() => refreshing.delete(key));
    refreshing.set(key, pending);
  }
  const result = await pending;
  Object.assign(link, result.link);
  return result.token;
}

const authorized = async (link: repo.Link, force = false) => ({
  headers: { Authorization: `Bearer ${await accessToken(link, force)}` },
  signal: AbortSignal.timeout(15_000),
});

/** Holds back while the app is resting or near a learned ceiling, and learns from every answer. */
async function request(link: repo.Link, path: string, method: SpotifyMethod = "GET"): Promise<Response> {
  const group = groupOf(path);
  const key = pauseKey(link.clientId, group);
  if (pausing.has(key) || (await restingUntil(link.clientId, group)) !== null) throw new Slowed();
  let reservation: Awaited<ReturnType<typeof reserve>> = null;
  const res = await spotifyFetch(`${API}${path}`, method, async (force) => {
    const init = await authorized(link, force);
    if (force && (await restingUntil(link.clientId, group)) !== null) throw new Slowed();
    reservation = await reserve(link.clientId, group);
    if (!reservation) throw new Slowed("budget");
    if (pausing.has(key)) throw new Slowed();
    return init;
  });
  if (!reservation) throw new Slowed();
  if (res.status !== 429) {
    await spent(group, reservation);
    return res;
  }
  pausing.set(key, (pausing.get(key) ?? 0) + 1);
  try {
    const body = asObject(await res.json().catch(() => null));
    const reason = str(asObject(body?.error)?.reason) || str(body?.reason);
    const asked = Number(res.headers.get("retry-after")) || 0;
    await slowDown(link.clientId, group, asked, reason, path);
    await refused(link.clientId, group, asked, reason, reservation);
  } finally {
    const pending = pausing.get(key)! - 1;
    if (pending) pausing.set(key, pending);
    else pausing.delete(key);
  }
  throw new Slowed("rateLimited");
}

/** Null for "nothing to report" (204). */
async function spotifyGet(link: repo.Link, path: string): Promise<Json | null> {
  const res = await request(link, path);
  if (res.status === 403) {
    throw new Revoked(
      "Spotify refused access. Check that your Spotify account is listed under User Management in your app, then connect again."
    );
  }
  if (res.status === 204) return null;
  // Spotify's own 5xx is as transient as a slowdown: skip this poll and try again on the next
  if (res.status >= 500) throw new Unavailable();
  if (!res.ok) throw new Error(`Spotify ${path} answered ${res.status}`);
  return asObject(await res.json().catch(() => null));
}

function trackInput(track: unknown): ScrobbleInput | null {
  const t = asObject(track);
  // podcast episodes are not scrobbled
  if (!t || (t.type !== undefined && t.type !== "track")) return null;
  const artist = str(asObject(list(t.artists)[0])?.name);
  const name = str(t.name);
  if (!artist || !name) return null;
  return {
    artist,
    track: name,
    album: str(asObject(t.album)?.name),
    duration: Math.round(numOr(t.duration_ms) / 1000),
  };
}

/** Null means the check did not complete. */
async function importRecent(link: repo.Link, wait = false): Promise<number | null> {
  const startedAt = Date.now();
  const check: SpotifyCheck = { at: startedAt, result: "checking", baseSeconds: null, pace: null };
  try {
    // claimed first, so a slow or failing account does not block the queue
    const recentAt = await nextPoll(link, RECENT_EVERY, IDLE_RECENT_EVERY, QUIET_AFTER, check);
    await saveCheck(link, "recent", check);
    check.result = "superseded";
    if (!(await repo.updateLink(link, { recentAt }))) return null;
    const { cursor, recentBefore, recentHead, imported } = link;
    let page = "";
    if (recentBefore !== null) page = `&before=${recentBefore}`;
    else if (cursor) page = `&after=${cursor}`;

    const reply = await spotifyGet(link, `/me/player/recently-played?limit=50${page}`);
    if (!Array.isArray(reply?.items)) throw new Error("Spotify recent plays response did not contain a list");
    const plays: { at: number; input: ScrobbleInput }[] = [];
    let oldest = Infinity;
    let head = recentHead ?? cursor;
    for (const item of reply.items) {
      const it = asObject(item);
      const at = Date.parse(str(it?.played_at));
      if (!Number.isFinite(at)) continue;
      oldest = Math.min(oldest, at);
      const input = trackInput(it?.track);
      if (!input || at <= cursor) continue;
      head = Math.max(head, at);
      // Spotify stamps a play when it ends; scrobbles are stamped with the start
      plays.push({ at, input: { ...input, timestamp: Math.floor(at / 1000) - Number(input.duration || 0) } });
    }
    // Keep the old high-water mark until every page in the gap has been covered.
    const more = cursor > 0 && reply.items.length === 50 && oldest > cursor && oldest < (recentBefore ?? Infinity);
    if (!plays.length && !more && recentBefore === null) {
      if (!(await repo.updateLink(link, { recentSuccessAt: startedAt }))) return null;
      check.result = "success";
      return 0;
    }
    plays.sort((a, b) => a.at - b.at);
    const added = await withLinkLock(
      link.userId,
      async () => {
        const current = await verifiedLink(link);
        if (!current || current.broken || current.cursor !== cursor || current.imported !== imported) return null;
        if (current.recentBefore !== recentBefore || current.recentHead !== recentHead) return null;
        let count = 0;
        if (plays.length) {
          const results = await scrobbleMany(
            link.userId,
            plays.map((p) => p.input),
            "spotify"
          );
          count = results.filter((r) => r.accepted).length;
        }
        const updated = await repo.updateLink(link, {
          cursor: more ? cursor : head,
          recentBefore: more ? oldest : null,
          recentHead: more ? head : null,
          recentAt: more || recentBefore !== null ? now() : current.recentAt,
          imported: imported + count,
          importedAt: count ? now() : current.importedAt,
          recentSuccessAt: startedAt,
        });
        if (!updated) return null;
        if (count) await markActive(link.userId);
        return count;
      },
      wait
    );
    if (added !== null) check.result = "success";
    return added;
  } catch (e) {
    check.result = checkFailure(e);
    if (!(e instanceof Stale) && (!(e instanceof Slowed) || e instanceof Unavailable)) {
      await repo.updateLink(link, { recentErrorAt: startedAt }).catch((error) => {
        log.error("Could not record Spotify sync failure", { userId: link.userId, error });
      });
    }
    await failed(link, e);
    return null;
  } finally {
    await saveCheck(link, "recent", check);
  }
}

type LocalPlay = { input: ScrobbleInput; start: number; done: boolean };
const localKey = (userId: number) => `spotify-local:${userId}`;
const listenedEnough = (duration: number) => Math.min(duration / 2, 240);

/**
 * Spotify leaves local files out of the listening history, so they scrobble from now playing instead: once enough has
 * been heard, or when the next track starts only after the local file would have ended.
 */
export async function followLocal(userId: number, reply: Json, input: ScrobbleInput | null) {
  const progress = numOr(reply.progress_ms) / 1000;
  const heard = Math.floor(progress);
  const start = now() - heard;
  const previous = await getJson<LocalPlay>(localKey(userId));
  const local = asObject(reply.item)?.is_local === true && input && Number(input.duration) >= 30 ? input : null;
  const duration = Number(local?.duration ?? 0);
  const same =
    previous &&
    local &&
    previous.input.artist === local.artist &&
    previous.input.track === local.track &&
    start >= previous.start - 15 &&
    start < previous.start + duration - 5;
  if (previous && !same && !previous.done && start >= previous.start + Number(previous.input.duration) - 5) {
    await scrobbleMany(userId, [{ ...previous.input, timestamp: previous.start }], "spotify");
  }
  if (!local) {
    if (previous) await takeJson(localKey(userId));
    return;
  }
  const play = same ? previous : { input: local, start, done: false };
  if (!play.done && heard >= listenedEnough(duration)) {
    await scrobbleMany(userId, [{ ...local, timestamp: play.start }], "spotify");
    play.done = true;
  }
  await setJson(localKey(userId), play, (duration + 3600) * 1000);
  if (!play.done) return Math.ceil(listenedEnough(duration)) - progress;
}

async function mirrorPlaying(link: repo.Link) {
  const check: SpotifyCheck = { at: Date.now(), result: "checking", baseSeconds: null, pace: null };
  try {
    const playingAt = await nextPoll(link, PLAYING_EVERY, IDLE_PLAYING_EVERY, IDLE_AFTER, check);
    await saveCheck(link, "playing", check);
    check.result = "superseded";
    if (!(await repo.updateLink(link, { playingAt }))) return;
    const reply = await spotifyGet(link, "/me/player/currently-playing");
    await withLinkLock(link.userId, async () => {
      const current = await verifiedLink(link);
      if (!current || current.broken) return;
      const mirrored = mirroredKey(link.userId);
      if (!reply || reply.is_playing !== true || reply.currently_playing_type !== "track") {
        // only what Spotify put there: another scrobbler's now playing stays
        const trackId = await takeJson<number>(mirrored);
        if (trackId) await clearNowPlaying(link.userId, trackId);
        check.result = "success";
        return;
      }
      await markActive(link.userId);
      // Playback brings the next history sync forward after a quiet spell.
      const recentDue = await nextPoll(link, RECENT_EVERY, IDLE_RECENT_EVERY, QUIET_AFTER);
      if (recentDue < current.recentAt) await repo.updateLink(link, { recentAt: recentDue });
      const input = trackInput(reply.item);
      const followUp = await followLocal(link.userId, reply, input);
      if (followUp !== undefined) {
        const due = now() + Math.ceil(followUp);
        if (due < playingAt) await repo.updateLink(link, { playingAt: due });
      }
      const ref = input && (await setNowPlaying(link.userId, input));
      if (ref) await setJson(mirrored, ref.trackId, 3600_000);
      check.result = "success";
    });
  } catch (e) {
    check.result = checkFailure(e);
    await failed(link, e);
  } finally {
    await saveCheck(link, "playing", check);
  }
}

async function failed(link: repo.Link, e: unknown): Promise<number> {
  if (e instanceof Stale) return 0;
  if (e instanceof Revoked) {
    try {
      const current = await verifiedLink(link);
      if (current) await repo.updateLink(link, { broken: e.message });
    } catch (err) {
      log.error("Could not mark Spotify link as broken", { userId: link.userId, error: err });
      Sentry.captureException(err);
    }
    return 0;
  }
  // a slow Spotify is retried on the next poll, like a 5xx
  const timedOut = e instanceof Error && e.name === "TimeoutError";
  if (!(e instanceof Slowed) && !timedOut) {
    log.error("Spotify request failed", { userId: link.userId, error: e });
    Sentry.captureException(e);
  }
  return 0;
}

/** No connected app could answer just now (all resting after a 429, or none connected): not the same as "not found". */
export class NoCapacity extends Error {}

let cataloguePool: { links: repo.Link[]; expiresAt: number } | undefined;
let loadingCataloguePool: Promise<repo.Link[]> | undefined;

async function catalogueCandidates(): Promise<repo.Link[]> {
  if (cataloguePool && Date.now() < cataloguePool.expiresAt) return cataloguePool.links;
  loadingCataloguePool ??= repo
    .catalogueLinks(25)
    .then((rows) => {
      const links = rows.filter((link, i, all) => all.findIndex((other) => other.clientId === link.clientId) === i);
      cataloguePool = { links, expiresAt: Date.now() + 400 };
      return links;
    })
    .finally(() => {
      loadingCataloguePool = undefined;
    });
  return loadingCataloguePool;
}

/**
 * GET from the Web API catalogue with whichever connected listener's app is free: each app takes at most one
 * call every 400ms, and the one used longest ago goes first. Null only when Spotify answered "no such thing".
 */
export async function catalogueGet(path: string, spare = false): Promise<Json | null> {
  // background ("spare") lookups wait while visitors are looking things up, skip apps rate limited within the
  // hour, and use each app at most every two seconds
  if (spare && (await getJson<number>("spotify-busy"))) throw new NoCapacity();
  if (!spare) await setJson("spotify-busy", 1, 3000);
  const links = await catalogueCandidates();
  const used = await getManyJson<number>(links.map((l) => `spotify-used:${l.clientId}`));
  const order = links
    .map((l, i) => ({ l, at: used[i] ?? 0, r: Math.random() }))
    .sort((a, b) => a.at - b.at || a.r - b.r)
    .map((x) => x.l);
  for (const link of order) {
    if (spare && (await getJson<number>(strikeKey(link.clientId)))) continue;
    if (spare && !(await attempt(`spotify-spare:${link.clientId}`, 1, 2000))) continue;
    if (!(await attempt(`spotify-turn:${link.clientId}`, 1, 400))) continue;
    await setJson(`spotify-used:${link.clientId}`, Date.now(), 3600_000);
    try {
      const res = await request({ ...link }, path);
      // this account can't; the importer marks a link that is really broken
      if (res.status === 401 || res.status === 403) continue;
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error(`Spotify ${path.split("?")[0]} answered ${res.status}`);
      const body = asObject(await res.json());
      if (!body) throw new Error(`Spotify ${path.split("?")[0]} returned an invalid response`);
      return body;
    } catch (e) {
      if (e instanceof Slowed || e instanceof Revoked || e instanceof Stale) continue;
      throw e;
    }
  }
  throw new NoCapacity();
}

async function view(link: repo.Link): Promise<SpotifyLink> {
  return {
    restingUntil: await restingUntil(link.clientId, "player"),
    account: { id: link.spotifyId, name: link.displayName },
    clientId: link.clientId,
    connectedAt: link.createdAt,
    lastImport: link.importedAt,
    lastSyncSuccess: link.recentSuccessAt,
    lastSyncError: link.recentErrorAt,
    imported: link.imported,
    broken: link.broken,
    playback: canPlay(link),
  };
}

export async function status(userId: number, req: Request): Promise<SpotifyStatus> {
  const redirectUri = redirectFor(req);
  if (!redirectUri) return { enabled: false };
  const link = await repo.findLink(userId);
  return { enabled: true, redirectUri, link: link && (await view(link)) };
}

export async function diagnostics(userId: number, banned: boolean): Promise<SpotifyDiagnostics | null> {
  const link = await repo.findLink(userId);
  if (!link) return null;
  const group = async (name: Group) => {
    const [restUntil, windows] = await Promise.all([
      restingUntil(link.clientId, name),
      quotaSnapshot(link.clientId, name),
    ]);
    return { restUntil, windows };
  };
  const [player, catalogue, lastActive, recent, playing, worker, workerNext] = await Promise.all([
    group("player"),
    group("catalogue"),
    getJson<number>(activeKey(userId)),
    getJson<SpotifyCheck>(checkKey(link, "recent")),
    getJson<SpotifyCheck>(checkKey(link, "playing")),
    getJson<NonNullable<SpotifyDiagnostics["worker"]>>(WORKER),
    getJson<number>(NEXT_POLL),
  ]);
  const at = now();
  let state: SpotifyDiagnostics["state"] = link.recentAt > at ? "scheduled" : "due";
  if (player.windows.some((w) => w.used !== null && w.budget !== null && w.used >= w.budget)) state = "budget";
  if (player.restUntil && player.restUntil > at) state = "cooldown";
  if (link.broken) state = "broken";
  if (banned) state = "banned";
  return {
    capturedAt: at,
    state,
    recentDue: link.recentAt || null,
    playingDue: link.playingAt || null,
    lastActive,
    lastSuccess: link.recentSuccessAt,
    lastImport: link.importedAt,
    worker,
    workerNext,
    checks: { recent, playing },
    quotas: { player, catalogue },
    paging: link.recentBefore !== null,
  };
}

/** Imports now instead of waiting for the next round. */
export async function syncNow(userId: number): Promise<SpotifySynced | null> {
  const link = await repo.findLink(userId);
  if (!link) return null;
  const imported = link.broken ? null : await importRecent(link, true);
  return { imported, link: await view((await repo.findLink(userId)) ?? link) };
}

const POSITION_FRESH = 1500;
const positions = new PlaybackCache();
const invalidateCurrentPlayback = (userId: number) => invalidatePlayback(userId, positions, takeJson, clearNowPlaying);

async function fetchPlaying(link: repo.Link): Promise<Fetched | null> {
  try {
    const sent = Date.now();
    const reply = await spotifyGet(link, "/me/player/currently-playing");
    const spreadMs = (Date.now() - sent) / 2;
    const input = reply?.currently_playing_type === "track" ? trackInput(reply.item) : null;
    if (!reply || !input) return null;
    return {
      track: str(input.track),
      artist: str(input.artist),
      progressMs: numOr(reply.progress_ms),
      durationMs: numOr(asObject(reply.item)?.duration_ms),
      playing: reply.is_playing === true,
      spreadMs,
      at: sent + spreadMs,
    };
  } catch (e) {
    await failed(link, e);
    return null;
  }
}

// Asked for straight from Spotify, since the background poll runs only once a minute. Several tabs share one answer
// for a moment. Spotify reads the position somewhere during the request, so it is dated to the middle of it.
export async function playingNow(userId: number): Promise<SpotifyNow> {
  // For shared results, read the link after the fetch so one read also verifies its generation.
  const previous = positions.peek(userId);
  if (previous) {
    const last = await previous.promise;
    if (positions.isCurrent(userId, previous) && last && last.at >= Date.now() - POSITION_FRESH) {
      const identity = await repo.playbackLink(userId);
      if (!identity || identity.broken) {
        positions.delete(userId);
        return { connected: false, playing: null };
      }
      if (previous.generation === playbackGeneration(identity) && positions.isCurrent(userId, previous)) {
        return { connected: true, playing: { ...last, ageMs: Date.now() - last.at } };
      }
    }
  }
  const link = await repo.findLink(userId);
  if (!link || link.broken) {
    positions.delete(userId);
    return { connected: false, playing: null };
  }
  const generation = playbackGeneration(link);
  let cached = positions.get(userId, generation);
  if (cached === previous) cached = undefined;
  if (!cached) cached = positions.set(userId, generation, fetchPlaying(link));
  const result = await cached.promise;
  const current = await repo.playbackLink(userId);
  if (!isPlaybackCurrent(link, current)) {
    if (positions.isCurrent(userId, cached)) positions.delete(userId);
    return { connected: !!current && !current.broken, playing: null };
  }
  if (!result && positions.isCurrent(userId, cached)) positions.delete(userId);
  return { connected: true, playing: result && { ...result, ageMs: Date.now() - result.at } };
}

export async function seek(userId: number, positionMs: number): Promise<boolean> {
  const link = await repo.findLink(userId);
  if (!link || link.broken || !canPlay(link)) return false;
  try {
    const res = await request(link, `/me/player/seek?position_ms=${positionMs}`, "PUT");
    if (res.status !== 204) return false;
    positions.delete(userId);
    return true;
  } catch (e) {
    await failed(link, e);
    return false;
  }
}

export const disconnect = async (userId: number) =>
  (await withLinkLock(
    userId,
    async () => {
      const dropped = await repo.dropLink(userId);
      await invalidateCurrentPlayback(userId);
      return dropped;
    },
    true
  )) ?? false;

export async function playerToken(userId: number): Promise<{ token: string | null; expiresAt: number }> {
  const link = await repo.findLink(userId);
  if (!link || !canPlay(link)) return { token: null, expiresAt: 0 };
  try {
    const token = await accessToken(link);
    return { token, expiresAt: link.expiresAt };
  } catch (e) {
    await failed(link, e);
    return { token: null, expiresAt: 0 };
  }
}

async function eachLink(links: repo.Link[], job: (link: repo.Link) => Promise<unknown>) {
  let next = 0;
  const run = async () => {
    while (next < links.length) {
      const link = links[next++]!;
      await job(link).catch((e) => failed(link, e));
    }
  };
  await Promise.all(Array.from({ length: Math.min(TICK_WORKERS, links.length) }, run));
}

const NEXT_POLL = "spotify:next-poll-at";
const MIN_POLL_MS = 15_000;
const MAX_POLL_MS = 60_000;

async function pollSpotify(): Promise<number> {
  const upcoming = await getJson<number>(NEXT_POLL);
  if (upcoming !== null && upcoming > Date.now()) return upcoming;
  const next = await exclusive("spotify", 5 * 60_000, async () => {
    const upcoming = await getJson<number>(NEXT_POLL);
    if (upcoming !== null && upcoming > Date.now()) return upcoming;
    await setJson(WORKER, { at: now(), state: "running" }, 86400_000);
    try {
      await eachLink(await repo.playingDue(now(), 50), mirrorPlaying);
      await eachLink(await repo.dueLinks(now(), 25), importRecent);
      await repo.dropStalePending(now() - PENDING_FOR);
      const due = await repo.nextPollAt();
      const at = Date.now();
      const delay = due === null ? MAX_POLL_MS : Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, (due + 1) * 1000 - at));
      await setJson(NEXT_POLL, at + delay, delay);
      await setJson(WORKER, { at: now(), state: "complete" }, 86400_000);
      return at + delay;
    } catch (error) {
      await setJson(WORKER, { at: now(), state: "failed" }, 86400_000);
      throw error;
    }
  });
  return next ?? Date.now() + MIN_POLL_MS;
}

export function startSpotify() {
  const g = globalThis as {
    __spinSpotify?: ReturnType<typeof setTimeout>;
    __spinSpotifyTick?: () => Promise<void>;
  };
  clearTimeout(g.__spinSpotify);
  const tick = async () => {
    let next = Date.now() + MIN_POLL_MS;
    try {
      next = await pollSpotify();
    } catch (e) {
      log.error("Spotify polling loop failed", { error: e });
      Sentry.captureException(e);
      next = Date.now() + MIN_POLL_MS;
    } finally {
      if (g.__spinSpotifyTick === tick) g.__spinSpotify = setTimeout(tick, Math.max(0, next - Date.now()));
    }
  };
  g.__spinSpotifyTick = tick;
  g.__spinSpotify = setTimeout(tick, MIN_POLL_MS);
}
