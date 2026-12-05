import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { IMPORT_CHUNK, type ImportHistory, type ImportRejection, type ImportState } from "../../shared/imports";
import { parseImportFile } from "../../src/file-import";
import type { ScrobbleResult } from "../../shared/listening";
import {
  importChunks,
  importFeedback,
  importJobs,
  listeningSuspicion,
  lovedTracks,
  nowPlaying,
  relayMirrors,
  scrobbles,
  sessions,
  suspicionQueue,
  tracks,
  userAlbums,
  userArtists,
  users,
  userTracks,
} from "../db/schema";
import { digest, now } from "../util";

const testUrl = process.env.LISTENING_TEST_DATABASE_URL;
const AT = 1_704_110_400;
const runId = randomBytes(6).toString("hex");
const song = { artist: `Étude ${runId}`, album: 'Live, "Encore"', track: 'Part "One", reprise' };

let db: typeof import("../db/client").db;
let pg: typeof import("../db/client").pg;
let importPg: typeof import("../db/client").importPg;
let repo: typeof import("./repo");
let service: typeof import("./service");
let runImportRound: typeof import("./imports").runImportRound;
let router: InstanceType<typeof import("../http").Router>;

async function listener(label: string, fields: Partial<typeof users.$inferInsert> = {}) {
  const username = `test-${label}-${runId}`;
  const [user] = await db
    .insert(users)
    .values({
      username,
      usernameNorm: username,
      email: `${username}@example.test`,
      passwordHash: "unused",
      registeredAt: AT,
      ...fields,
    })
    .returning({ id: users.id });
  const token = randomBytes(32).toString("hex");
  await db.insert(sessions).values({ token: digest(token), userId: user!.id, createdAt: now(), lastSeenAt: now() });
  return {
    id: user!.id,
    request(path: string, method = "GET", body?: unknown) {
      return router.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers:
            body === undefined
              ? { cookie: `sid=${token}` }
              : {
                  cookie: `sid=${token}`,
                  "content-type": "application/json",
                },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      );
    },
  };
}

async function json<T>(response: Response, status = 200): Promise<T> {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body as T;
}

async function tallies(userId: number) {
  const [artist, album, track] = await Promise.all([
    db
      .select({ id: userArtists.artistId, plays: userArtists.plays })
      .from(userArtists)
      .where(eq(userArtists.userId, userId)),
    db
      .select({ id: userAlbums.albumId, plays: userAlbums.plays })
      .from(userAlbums)
      .where(eq(userAlbums.userId, userId)),
    db
      .select({ id: userTracks.trackId, plays: userTracks.plays })
      .from(userTracks)
      .where(eq(userTracks.userId, userId)),
  ]);
  return { artist, album, track };
}

describe.skipIf(!testUrl)("listening regressions with migrated PostgreSQL", () => {
  beforeAll(async () => {
    const url = new URL(testUrl!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/sonosphere_listening_test") {
      throw new Error("Use a disposable local PostgreSQL database named sonosphere_listening_test");
    }
    process.env.DATABASE_URL = url.href;
    process.env.MBDB_URL = "";
    process.env.VALKEY_URL = "";
    const client = await import("../db/client");
    expect(client.databaseUrl).toBe(url.href);
    ({ db, pg, importPg } = client);
    const { Router } = await import("../http");
    const imports = await import("./imports");
    const listening = await import("./routes");
    const account = await import("../account/routes");
    repo = await import("./repo");
    service = await import("./service");
    runImportRound = imports.runImportRound;
    router = new Router();
    router.include(imports.router, listening.router, account.router);
  }, 30_000);

  afterAll(async () => {
    await Promise.all([pg?.end(), importPg?.end()]);
  });

  test.each([
    ["America/New_York", "2024-03-10", ["04:59", "05:00", "07:00", "08:00", "08:01"], [{ k: "2024-03-10", c: 3 }]],
    [
      "America/Goose_Bay",
      "2006-10-29",
      ["02:59", "03:00", "03:01", "04:00", "04:01"],
      [
        { k: "2006-10-28", c: 1 },
        { k: "2006-10-29", c: 2 },
      ],
    ],
  ] as const)("daily series clips partial buckets in %s", async (zone, day, times, expected) => {
    const user = await listener(`series-${day}`);
    const at = (time: string) => Date.parse(`${day}T${time}:00Z`) / 1000;
    await service.scrobbleMany(
      user.id,
      times.map((time) => ({ ...song, timestamp: at(time) })),
      "import"
    );
    expect(await repo.series({ userId: user.id, from: at(times[1]), to: at(times[4]) }, "day", zone)).toEqual([
      ...expected,
    ]);
  });

  test("validates and deduplicates ingested plays per user, track and second", async () => {
    const user = await listener("ingest");
    const other = await listener("ingest-other");
    const play = { ...song, timestamp: AT };
    const tracks = [
      { ...play, artist: "" },
      { ...play, timestamp: service.OLDEST - 1 },
      { ...play, timestamp: now() + 7200 },
      play,
      { ...play, timestamp: AT + 0.9 },
      { ...play, timestamp: AT + 1 },
      { ...play, track: "Another track" },
    ];
    const response = await json(await user.request("/api/scrobble", "POST", { tracks }));
    expect(response).toMatchObject({ accepted: 3, ignored: 4 });
    const independently = await Promise.all([user, other].map((u) => u.request("/api/scrobble", "POST", play)));
    expect(await json(independently[0]!)).toMatchObject({ accepted: 0, ignored: 1 });
    expect(await json(independently[1]!)).toMatchObject({ accepted: 1, ignored: 0 });
    expect((await tallies(user.id)).track.map((row) => row.plays).sort()).toEqual([1, 2]);
  });

  test("public charts and listener rankings enforce eligibility while retaining personal history", async () => {
    const { topListeners } = await import("../catalog/repo");
    const { leaderPage } = await import("../home/repo");
    const { topListeners: lbTopListeners } = await import("../listenbrainz/repo");
    const at = now() - 300;
    const established = await listener("chart-established");
    const verified = await listener("chart-verified", { registeredAt: at - 2 * 86_400, emailVerifiedAt: at });
    const privateUser = await listener("chart-private", { privateListening: true });
    const newVerified = await listener("chart-fresh", { registeredAt: at, emailVerifiedAt: at });
    const newUnverified = await listener("chart-pending", { registeredAt: at - 2 * 86_400 });
    const suspended = await listener("chart-suspended");
    const banned = await listener("chart-banned");
    const people = [established, verified, privateUser, newVerified, newUnverified, suspended, banned];
    const input = { ...song, artist: `Chart eligibility ${runId}`, timestamp: at, duration: 210 };
    const results: Extract<ScrobbleResult, { accepted: true }>[] = [];
    for (const person of people) {
      const [result] = await service.scrobbleMany(person.id, [input], "import");
      if (!result.accepted) throw new Error(result.reason);
      results.push(result);
      await repo.setLoved(person.id, result.trackId, true);
    }
    await db.update(users).set({ suspended: true }).where(eq(users.id, suspended.id));
    await db.update(users).set({ banned: true }).where(eq(users.id, banned.id));
    const [{ artistId, albumId, trackId }] = results;
    const window = { from: at - 60, to: at + 1 };
    const rankedIds = [established.id, verified.id];
    const fixtureIds = new Set(people.map(({ id }) => id));
    const fixtureRanks = (items: { id: number }[]) => items.map(({ id }) => id).filter((id) => fixtureIds.has(id));

    for (const range of [{}, window]) {
      const scope = { ...range, global: true, artistId };
      const [artists, albums, rankedTracks] = await Promise.all([
        repo.topArtists(scope),
        repo.topAlbums(scope),
        repo.topTracks(scope),
      ]);
      for (const page of [artists, albums, rankedTracks]) {
        expect(page.total).toBe(1);
        expect(page.items).toEqual([expect.objectContaining({ listeners: 3, playcount: 3 })]);
      }
      expect(await repo.topTracks(scope, 1, 1)).toEqual({ total: 1, items: [] });
    }
    for (const [kind, id] of [
      ["artist", artistId!],
      ["album", albumId!],
      ["track", trackId!],
    ] as const) {
      expect((await topListeners(kind, id, 20)).map((item) => item.id).sort((a, b) => a - b)).toEqual(rankedIds);
    }
    expect(await lbTopListeners(eq(scrobbles.trackId, trackId!), window.from, window.to, 20)).toMatchObject({
      people: 2,
      plays: 2,
    });
    for (const period of ["7day", "overall"] as const) {
      for (const board of ["scrobbles", "artists", "hours", "loves", "fans"] as const) {
        const { items } = await leaderPage(board, period, { page: 1, offset: 0, limit: 500 });
        expect(fixtureRanks(items).sort((a, b) => a - b)).toEqual(rankedIds);
      }
    }
    expect(await repo.topTracks({ userId: suspended.id })).toMatchObject({
      total: 1,
      items: [{ id: trackId, playcount: 1 }],
    });

    const [excluded] = await service.scrobbleMany(
      newVerified.id,
      [{ ...input, artist: `Pending chart eligibility ${runId}` }],
      "import"
    );
    if (!excluded.accepted) throw new Error(excluded.reason);
    const pending = { global: true, artistId: excluded.artistId };
    expect(await repo.topTracks(pending)).toEqual({ items: [], total: 0 });
    await db.update(tracks).set({ baseListeners: 2, basePlaycount: 4 }).where(eq(tracks.id, excluded.trackId!));
    expect(await repo.topTracks(pending)).toMatchObject({ total: 1, items: [{ listeners: 2, playcount: 4 }] });

    await db.update(users).set({ suspended: false }).where(eq(users.id, suspended.id));
    await db.update(users).set({ emailVerifiedAt: at }).where(eq(users.id, newUnverified.id));
    expect(await repo.topTracks({ global: true, artistId })).toMatchObject({
      items: [{ listeners: 5, playcount: 5 }],
    });
  });

  test("live listening quotas reject writes before filing and keep history imports available", async () => {
    const { charge } = await import("../kv");
    const user = await listener("live-budget");
    const play = { ...song, track: `Live budget ${runId}`, timestamp: AT };
    expect(await charge(`scrobble-plays:${user.id}`, 4999, 5000, 3600)).toBe(0);
    expect((await service.scrobbleMany(user.id, [play], "api:fixture"))[0].accepted).toBe(true);
    const next = { ...play, timestamp: AT + 180 };
    const response = await user.request("/api/scrobble", "POST", next);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    await expect(service.scrobbleMany(user.id, [next], "lb:fixture")).rejects.toMatchObject({ status: 429 });
    expect((await tallies(user.id)).track).toEqual([expect.objectContaining({ plays: 1 })]);
    const { drainRelayMirrors, relayMirrorStore } = await import("../listenbrainz/mirrors");
    const mirror = await relayMirrorStore.queue(user.id, {
      type: "single",
      listens: [{ ...next, client: "fixture", mbid: null }],
    });
    await relayMirrorStore.accept(mirror);
    await drainRelayMirrors();
    const [pending] = await db.select().from(relayMirrors).where(eq(relayMirrors.id, mirror));
    expect(pending).toMatchObject({ attempts: 0, failedAt: null, ready: true });
    expect(pending.nextAt).toBeGreaterThan(now());

    const [imported] = await service.scrobbleMany(user.id, [next], "import");
    expect(imported.accepted).toBe(true);

    expect(await charge(`nowplaying:${user.id}`, 120, 120, 60)).toBe(0);
    expect((await user.request("/api/nowplaying", "POST", play)).status).toBe(429);
    expect(await charge(`love:${user.id}`, 300, 300, 3600)).toBe(0);
    await expect(repo.setLoved(user.id, imported.trackId!, true)).rejects.toMatchObject({ status: 429 });
    expect(await db.select().from(lovedTracks).where(eq(lovedTracks.userId, user.id))).toEqual([]);
  });

  test("a scrobbling pause refuses live plays and now playing, keeps imports, and ends on time", async () => {
    const user = await listener("pause");
    const play = { ...song, track: `Paused ${runId}`, timestamp: AT };
    const pause = (body: unknown) => user.request("/api/me/scrobble-pause", "POST", body);
    await json(await pause({ pause: "forever" }), 400);
    expect(await json(await pause({ pause: "untilResumed" }))).toEqual({ scrobblesPausedUntil: 0 });

    expect((await service.scrobbleMany(user.id, [play], "api:fixture"))[0]).toMatchObject({
      accepted: false,
      reason: "Scrobbling is paused",
    });
    await json(await user.request("/api/nowplaying", "POST", play));
    expect(await db.select().from(nowPlaying).where(eq(nowPlaying.userId, user.id))).toEqual([]);
    expect((await service.scrobbleMany(user.id, [play], "import"))[0].accepted).toBe(true);

    const timed = await json<{ scrobblesPausedUntil: number }>(await pause({ pause: "hour" }));
    expect(timed.scrobblesPausedUntil).toBeGreaterThan(now() + 3590);
    await repo.pauseScrobbles(user.id, now() - 1);
    const later = { ...play, timestamp: AT + 300 };
    expect((await service.scrobbleMany(user.id, [later], "api:fixture"))[0].accepted).toBe(true);

    expect(await json(await pause({ pause: null }))).toEqual({ scrobblesPausedUntil: null });
    expect((await tallies(user.id)).track).toEqual([expect.objectContaining({ plays: 2 })]);
  });

  test("returns ranked recommendation albums for an artist with listens", async () => {
    const user = await listener("album-recs");
    const artist = `Album recommendations ${runId}`;
    await json(await user.request("/api/scrobble", "POST", { ...song, artist, timestamp: AT }));
    const { items } = await repo.topArtists({ userId: user.id });
    const [seed] = items;
    expect(seed?.name).toBe(artist);
    const albums = await repo.topAlbumsByArtist([seed!.id], 1);
    expect(albums.get(seed!.id)).toEqual([expect.objectContaining({ title: song.album, artist, image: null })]);
  });

  test("keeps all listens at a cursor's boundary second in either direction", async () => {
    const { listens } = await import("../listenbrainz/repo");
    const user = await listener("listen-pages");
    const middle = [song.track, "Second track", "Third track"];
    const rows = [
      { ...song, track: "Oldest", timestamp: AT - 1 },
      ...middle.map((track) => ({ ...song, track, timestamp: AT })),
      { ...song, track: "Newest", timestamp: AT + 1 },
    ];
    expect((await service.scrobbleMany(user.id, rows, "import")).every((r) => r.accepted)).toBe(true);

    const newerFirst = await listens(user.id, 0, 0, 2);
    expect(newerFirst.map((r) => r.title)).toEqual(["Newest", ...middle.toReversed()]);
    expect((await listens(user.id, 0, newerFirst.at(-1)!.playedAt, 2)).map((r) => r.title)).toEqual(["Oldest"]);

    const olderFirst = await listens(user.id, AT - 2, 0, 2);
    expect(olderFirst.map((r) => r.title)).toEqual(["Oldest", ...middle]);
    expect((await listens(user.id, olderFirst.at(-1)!.playedAt, 0, 2)).map((r) => r.title)).toEqual(["Newest"]);
  });

  test("resumes a large upload across chunks and safely replays already committed plays", async () => {
    const user = await listener("import");
    const first = Array.from({ length: IMPORT_CHUNK }, (_, i) => ({ ...song, timestamp: AT + i }));
    const last = { ...song, timestamp: AT + IMPORT_CHUNK };
    const tail = [{}, song, { ...song, timestamp: "invalid" }, { ...song, timestamp: 0.5 }, last];
    const total = first.length + tail.length;
    const { job } = await json<ImportState>(await user.request("/api/import", "POST", { total, source: "spotify" }));
    const path = `/api/import/${job!.id}`;
    await json(await user.request(`${path}/chunk`, "POST", { n: 0, rows: first }));
    await json(await user.request(`${path}/chunk`, "POST", { n: 0, rows: first }));
    await json(await user.request(`${path}/start`, "POST", {}), 400);
    await json(await user.request(`${path}/chunk`, "POST", { n: 1, rows: tail }));
    const [stored] = await db
      .select({ rows: importChunks.rows })
      .from(importChunks)
      .where(and(eq(importChunks.jobId, job!.id), eq(importChunks.n, 1)));
    expect(stored?.rows).toHaveLength(tail.length);
    for (let i = 0; i < 2; i++) {
      expect(await json(await user.request(`${path}/start`, "POST", {}))).toMatchObject({ job: { status: "queued" } });
    }

    // Model a restart after a write committed but before the worker saved its cursor.
    const replay = first.slice(0, 1000);
    expect((await service.scrobbleMany(user.id, replay, "import")).filter((r) => r.accepted)).toHaveLength(
      replay.length
    );
    for (let i = 0; i < 5; i++) {
      await runImportRound();
      const [saved] = await db.select().from(importJobs).where(eq(importJobs.id, job!.id));
      if (saved?.status === "done") break;
    }
    expect(await json(await user.request("/api/import"))).toMatchObject({
      job: { status: "done", done: total, accepted: first.length + 1 - replay.length },
    });
    expect(await json<ImportHistory>(await user.request("/api/import/history"))).toMatchObject({
      receipts: [
        {
          id: job!.id,
          source: "spotify",
          added: 1,
          duplicates: replay.length,
          rejected: 4,
          from: AT,
          to: last.timestamp,
          downloadable: 4,
        },
      ],
      next: null,
    });
    const download = await user.request(`${path}/rejected`);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(await json<ImportRejection[]>(download)).toHaveLength(4);
    const other = await listener("other-import");
    expect(await json<ImportHistory>(await other.request("/api/import/history"))).toEqual({ receipts: [], next: null });
    await json(await other.request(`${path}/rejected`), 404);
    expect(await db.select().from(importChunks).where(eq(importChunks.jobId, job!.id))).toEqual([]);
    expect(await repo.counts({ userId: user.id })).toMatchObject({ playcount: first.length + 1 });
    expect((await tallies(user.id)).track.map((r) => r.plays)).toEqual([first.length + 1]);
  }, 65_000);

  test("suspicion scoring that fails after the commit is retried and counts each play once", async () => {
    const { drainSuspicion } = await import("./suspicion");
    const user = await listener("suspicion");
    const plays = Array.from({ length: 6 }, (_, i) => ({ ...song, duration: 240, timestamp: AT + i * 5 }));
    const check = `suspicion_fail_${runId}`;
    await pg.unsafe(`ALTER TABLE listening_suspicion ADD CONSTRAINT ${check} CHECK (user_id <> ${user.id})`);
    try {
      await service.scrobbleMany(user.id, plays, "web");
      await service.scrobbleMany(user.id, plays, "web");
    } finally {
      await pg.unsafe(`ALTER TABLE listening_suspicion DROP CONSTRAINT ${check}`);
    }
    const queued = await db.select().from(suspicionQueue).where(eq(suspicionQueue.userId, user.id));
    expect(queued).toHaveLength(6);
    expect(queued.every((q) => q.attempts === 1 && q.nextAt > now())).toBe(true);

    await db.update(suspicionQueue).set({ nextAt: 0 }).where(eq(suspicionQueue.userId, user.id));
    await drainSuspicion();
    const [scored] = await db.select().from(listeningSuspicion).where(eq(listeningSuspicion.userId, user.id));
    expect(scored!.score).toBeGreaterThan(0);
    expect(await db.select().from(suspicionQueue).where(eq(suspicionQueue.userId, user.id))).toEqual([]);

    await drainSuspicion();
    const [again] = await db.select().from(listeningSuspicion).where(eq(listeningSuspicion.userId, user.id));
    expect(again!.score).toBe(scored!.score);
  });

  test("a superseded import worker cannot commit after a new owner takes the lease", async () => {
    const { takeFence } = await import("../leases");
    const { LeaseLost } = await import("../kv");
    const user = await listener("fenced");
    const [job] = await db
      .insert(importJobs)
      .values({ userId: user.id, kind: "scrobbles", status: "queued", total: 1, createdAt: now(), updatedAt: now() })
      .returning({ id: importJobs.id });
    await db.insert(importChunks).values({ jobId: job!.id, n: 0, rows: [{ ...song, timestamp: AT }] });
    const name = `imports-${runId}`;
    const superseded = await takeFence(name);
    const current = await takeFence(name);

    let error: unknown;
    await runImportRound(undefined, superseded).catch((e) => (error = e));
    expect(error).toBeInstanceOf(LeaseLost);
    expect(await repo.recentTotal({ userId: user.id })).toBe(0);
    const [untouched] = await db.select().from(importJobs).where(eq(importJobs.id, job!.id));
    expect(untouched).toMatchObject({ status: "queued", done: 0, failures: 0 });

    await runImportRound(undefined, current);
    expect(await repo.recentTotal({ userId: user.id })).toBe(1);
  });

  test("rolls back file import data when its progress checkpoint fails", async () => {
    const user = await listener("checkpoint");
    const [job] = await db
      .insert(importJobs)
      .values({ userId: user.id, kind: "scrobbles", status: "queued", total: 1, createdAt: now(), updatedAt: now() })
      .returning({ id: importJobs.id });
    await db.insert(importChunks).values({ jobId: job!.id, n: 0, rows: [{ ...song, timestamp: AT }] });
    const check = `import_checkpoint_${runId}`;
    await pg.unsafe(`ALTER TABLE import_jobs ADD CONSTRAINT ${check} CHECK (id <> ${job!.id} OR done = 0)`);
    try {
      await runImportRound();
      expect(await repo.recentTotal({ userId: user.id })).toBe(0);
      const [pending] = await db.select().from(importJobs).where(eq(importJobs.id, job!.id));
      expect(pending).toMatchObject({ cursor: 0, done: 0, accepted: 0, failures: 1 });
    } finally {
      await pg.unsafe(`ALTER TABLE import_jobs DROP CONSTRAINT ${check}`);
    }
    await runImportRound();
    expect(await repo.recentTotal({ userId: user.id })).toBe(1);
    await runImportRound();
    expect(await json(await user.request("/api/import"))).toMatchObject({
      job: { status: "done", done: 1, accepted: 1 },
    });
  });

  test("repairs album drift and offsetting track tally errors", async () => {
    const user = await listener("tally-repair");
    await service.scrobbleMany(
      user.id,
      [0, 1, 2, 3].map((i) => ({
        ...song,
        track: i < 2 ? "First tally track" : "Second tally track",
        timestamp: AT + i,
      })),
      "import"
    );
    const before = await tallies(user.id);
    const [first, second] = before.track;
    await db
      .update(userTracks)
      .set({ plays: 1 })
      .where(and(eq(userTracks.userId, user.id), eq(userTracks.trackId, first!.id)));
    await db
      .update(userTracks)
      .set({ plays: 3 })
      .where(and(eq(userTracks.userId, user.id), eq(userTracks.trackId, second!.id)));
    await db.update(userAlbums).set({ plays: 1 }).where(eq(userAlbums.userId, user.id));
    await repo.verifyTallies();
    const after = await tallies(user.id);
    expect(after.album).toEqual(before.album);
    expect(after.track).toHaveLength(before.track.length);
    expect(after.track).toEqual(expect.arrayContaining(before.track));
  });

  test("restores ListenBrainz feedback that precedes its play mapping in another slice", async () => {
    const user = await listener("early-feedback");
    const recordingMbid = crypto.randomUUID();
    const [job] = await db
      .insert(importJobs)
      .values({ userId: user.id, kind: "listenbrainz", status: "queued", total: 2, createdAt: now(), updatedAt: now() })
      .returning({ id: importJobs.id });
    await db.insert(importChunks).values([
      { jobId: job!.id, n: 0, rows: [{ artist: "", track: "", album: "", score: 1, recordingMbid, timestamp: AT }] },
      { jobId: job!.id, n: 1, rows: [{ ...song, recordingMbid, timestamp: AT + 1 }] },
    ]);
    for (let i = 0; i < 3; i++) await runImportRound();
    expect(await json(await user.request("/api/import"))).toMatchObject({
      job: { status: "done", done: 2, accepted: 2 },
    });
    expect(await db.select().from(lovedTracks).where(eq(lovedTracks.userId, user.id))).toMatchObject([
      { createdAt: AT },
    ]);
    expect(await db.select().from(importFeedback).where(eq(importFeedback.jobId, job!.id))).toEqual([]);
  });

  test("fails an incomplete staged import instead of proceeding to loved tracks", async () => {
    const user = await listener("missing-chunk");
    await db.insert(importJobs).values({
      userId: user.id,
      kind: "scrobbles",
      status: "queued",
      total: 3,
      done: 2,
      failures: 29,
      thenLoved: true,
      createdAt: now(),
      updatedAt: now(),
    });

    await runImportRound();
    expect(await json(await user.request("/api/import"))).toMatchObject({
      job: { status: "failed", done: 2, total: 3 },
    });
  });

  test("keeps importing file rows while a Last.fm page is waiting", async () => {
    const remote = await listener("slow-remote");
    const local = await listener("local-lane");
    await db.insert(importJobs).values({
      userId: remote.id,
      kind: "lastfm",
      status: "queued",
      lastfmUser: "fixture-remote",
      createdAt: now() - 1,
      updatedAt: now() - 1,
    });
    const [job] = await db
      .insert(importJobs)
      .values({ userId: local.id, kind: "scrobbles", status: "queued", total: 1, createdAt: now(), updatedAt: now() })
      .returning({ id: importJobs.id });
    await db.insert(importChunks).values({ jobId: job!.id, n: 0, rows: [{ ...song, timestamp: AT }] });

    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<Response>();
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async () => {
        started.resolve();
        return page.promise;
      },
      { preconnect: original.preconnect }
    );
    const round = runImportRound();
    try {
      await started.promise;
      const until = Date.now() + 3_000;
      let done = 0;
      while (!done && Date.now() < until) {
        const [localJob] = await db
          .select({ done: importJobs.done })
          .from(importJobs)
          .where(eq(importJobs.id, job!.id));
        done = localJob?.done ?? 0;
        if (!done) await Bun.sleep(25);
      }
      expect(done).toBe(1);
    } finally {
      page.resolve(Response.json({ recenttracks: { track: [], "@attr": { totalPages: "0", total: "0" } } }));
      await round;
      globalThis.fetch = original;
    }
  }, 10_000);

  test("fetches Last.fm pages concurrently and continues after a nonfinal page with no eligible plays", async () => {
    const user = await listener("lastfm");
    await db.insert(importJobs).values({
      userId: user.id,
      kind: "lastfm",
      status: "queued",
      lastfmUser: `fixture-${runId}`,
      lastfmTo: AT + 10,
      createdAt: now(),
      updatedAt: now(),
    });
    const original = globalThis.fetch;
    const requested: number[] = [];
    let inFlight = 0;
    let peak = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.searchParams.get("method") !== "user.getrecenttracks") {
        return Response.json({ lovedtracks: { track: [], "@attr": { totalPages: "0", total: "0" } } });
      }
      const page = Number(url.searchParams.get("page"));
      requested.push(page);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(20);
      inFlight--;
      return Response.json({
        recenttracks: {
          track: [
            {
              name: `Track ${page}`,
              artist: { "#text": song.artist },
              album: { "#text": song.album },
              ...(page === 2 ? { "@attr": { nowplaying: "true" } } : { date: { uts: String(AT + page) } }),
            },
          ],
          "@attr": { totalPages: "6", total: "6" },
        },
      });
    }) as typeof fetch;
    try {
      for (let i = 0; i < 4; i++) await runImportRound();
    } finally {
      globalThis.fetch = original;
    }
    expect(peak).toBeGreaterThan(1);
    expect(requested).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await json(await user.request("/api/import"))).toMatchObject({
      job: { status: "done", done: 5, accepted: 5 },
    });
    expect(await repo.counts({ userId: user.id })).toMatchObject({ playcount: 5 });
  }, 30_000);

  test("rolls back a failed second correction batch, then resolves collisions and updates tallies", async () => {
    const user = await listener("correction");
    const replacement = { artist: `${song.artist} corrected`, album: "New album", track: "New title" };
    const inputs = Array.from({ length: 1001 }, (_, i) => ({ ...song, timestamp: AT + i }));
    const [first] = await service.scrobbleMany(user.id, inputs, "import");
    const [collision] = await service.scrobbleMany(user.id, [{ ...replacement, timestamp: AT }], "import");
    if (!first?.accepted || !collision?.accepted || collision.albumId === null) {
      throw new Error("Correction fixture was not filed");
    }
    const before = await tallies(user.id);
    const patch = { ...replacement, scope: "track" };

    const constraint = `correction_${runId}`;
    const src = await repo.findScrobble(user.id, first.id);
    if (!src) throw new Error("Source play was not filed");
    await pg.unsafe(`ALTER TABLE scrobbles ADD CONSTRAINT ${constraint} CHECK (
      NOT (user_id = ${user.id} AND played_at = ${AT + 1000} AND track_id = ${collision.trackId})
    )`);
    try {
      await expect(service.editScrobbles(src, "track", replacement)).rejects.toMatchObject({
        cause: { code: "23514", constraint_name: constraint },
      });
    } finally {
      await pg`ALTER TABLE scrobbles DROP CONSTRAINT ${pg(constraint)}`;
    }
    expect(await repo.findScrobble(user.id, first.id)).toMatchObject({
      trackId: first.trackId,
      albumId: first.albumId,
    });
    expect(await repo.findScrobble(user.id, collision.id)).not.toBeNull();
    expect(await repo.counts({ userId: user.id })).toMatchObject({ playcount: 1002 });
    expect(await tallies(user.id)).toEqual(before);

    expect(await json(await user.request(`/api/scrobble/${first.id}`, "PATCH", patch))).toMatchObject({
      changed: 1001,
    });
    expect(await repo.findScrobble(user.id, collision.id)).toBeNull();
    expect(await tallies(user.id)).toEqual({
      artist: [{ id: collision.artistId, plays: 1001 }],
      album: [{ id: collision.albumId, plays: 1001 }],
      track: [{ id: collision.trackId, plays: 1001 }],
    });
    await json(await user.request(`/api/scrobble/${first.id}`, "DELETE"));
    expect(await repo.counts({ userId: user.id })).toMatchObject({ playcount: 1000 });
    expect((await tallies(user.id)).track).toEqual([{ id: collision.trackId, plays: 1000 }]);
  }, 30_000);

  test("ranks each blast year from one set-based pass", async () => {
    const user = await listener("blasts");
    const clock = { name: null, minutes: 0 };
    const today = new Date(now() * 1000);
    const centreYear = today.getUTCFullYear();
    const at = (year: number) => Date.UTC(year, today.getUTCMonth(), today.getUTCDate(), 12) / 1000;
    const a = { artist: `Blast A ${runId}`, track: "A" };
    const b = { artist: `Blast B ${runId}`, track: "B" };
    const c = { artist: `Blast C ${runId}`, track: "C" };
    await service.scrobbleMany(
      user.id,
      [
        { ...a, timestamp: at(centreYear - 1) },
        { ...a, timestamp: at(centreYear - 1) + 1 },
        { ...b, timestamp: at(centreYear - 1) + 2 },
        { ...c, timestamp: at(centreYear - 2) },
      ],
      "import"
    );

    const result = await service.blasts(user.id, 0, clock);
    expect(result.years.map((year) => year.year)).toEqual([centreYear - 1, centreYear - 2]);
    expect(result.years[0]!.playcount).toBe(3);
    expect(result.years[0]!.topArtists.map((artist) => artist.name)).toEqual([a.artist, b.artist]);
    expect(result.years[0]!.topTracks.map((track) => track.title)).toEqual(["A", "B"]);
    expect(result.years[1]!.playcount).toBe(1);
    expect(result.years[1]!.topArtists.map((artist) => artist.name)).toEqual([c.artist]);
    expect(result.years[1]!.topTracks.map((track) => track.title)).toEqual(["C"]);
  });

  test("combines inclusive UTC dates with the recorded artist in CSV and JSON exports", async () => {
    const user = await listener("filtered-export");
    const day = Date.UTC(2024, 0, 1) / 1000;
    const end = day + 86_400;
    await service.scrobbleMany(
      user.id,
      [
        { ...song, timestamp: day - 1 },
        { ...song, timestamp: day },
        { ...song, artist: `${song.artist} other`, timestamp: day + 1 },
        { ...song, timestamp: end - 1 },
        { ...song, timestamp: end },
      ],
      "import"
    );

    const query = new URLSearchParams({ from: "2024-01-01", to: "2024-01-01", artist: song.artist.toUpperCase() });
    for (const format of ["csv", "json"]) {
      const response = await user.request(`/api/me/export?${query}&format=${format}`);
      expect(response.status).toBe(200);
      const parsed = await parseImportFile(new File([await response.text()], `scrobbles.${format}`));
      expect(parsed).toEqual({
        kind: "scrobbles",
        rows: [
          { ...song, timestamp: end - 1 },
          { ...song, timestamp: day },
        ],
      });
    }
  });

  test("streams CSV and JSON through a shared-second page boundary and reimports both formats", async () => {
    const user = await listener("export");
    const rows = Array.from({ length: 4999 }, (_, i) => ({ ...song, timestamp: AT + i + 1 }));
    rows.push({ ...song, timestamp: AT });
    rows.push({ ...song, album: "", track: "Track without an album", timestamp: AT });
    rows.push({ ...song, timestamp: AT - 1 });
    const filed = await service.scrobbleMany(user.id, rows, "import");
    expect(filed.every((r) => r.accepted)).toBe(true);
    const expected = rows.toReversed();
    expected.sort((a, b) => b.timestamp - a.timestamp);
    const sizes = [];
    for await (const page of repo.exportScrobbles(user.id)) sizes.push(page.length);
    expect(sizes).toEqual([5000, 2]);

    for (const format of ["csv", "json"]) {
      const response = await user.request(`/api/me/export?format=${format}`);
      expect(response.status).toBe(200);
      const parsed = await parseImportFile(new File([await response.text()], `scrobbles.${format}`));
      expect(parsed).toEqual({ kind: "scrobbles", rows: expected });
      const target = await listener(`roundtrip-${format}`);
      const accepted = await service.scrobbleMany(target.id, parsed.rows, "import");
      expect(accepted.every((r) => r.accepted)).toBe(true);
      const actual = [];
      for await (const page of repo.exportScrobbles(target.id)) actual.push(...page);
      const normalized = actual.map((r) => ({ ...r, album: r.album ?? "" }));
      const byTimeAndTrack = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
        b.timestamp - a.timestamp || a.track.localeCompare(b.track);
      expect(normalized.sort(byTimeAndTrack)).toEqual(expected.toSorted(byTimeAndTrack));
    }

    await service.importLoved(user.id, [{ ...song, timestamp: AT }]);
    const loved = await user.request("/api/me/export?what=loved");
    expect(loved.status).toBe(200);
    const parsed = await parseImportFile(new File([await loved.text()], "export-loved.json"));
    expect(parsed).toMatchObject({ kind: "loved", rows: [{ artist: song.artist, track: song.track, timestamp: AT }] });
    const target = await listener("loved");
    expect(await service.importLoved(target.id, parsed.rows)).toBe(1);
    expect(await service.importLoved(target.id, parsed.rows)).toBe(0);
    const copy = await target.request("/api/me/export?what=loved");
    expect(await json(copy)).toEqual(parsed.rows.map((row) => ({ ...row, album: row.album || null })));
  }, 90_000);
});
