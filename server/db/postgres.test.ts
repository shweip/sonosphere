import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { applyMigrations } from "./migrate";

const fixture = process.env.SONOSPHERE_TEST_POSTGRES;
const integration = test.skipIf(!fixture);
const migrationsFolder = `${import.meta.dir}/migrations`;
const migrations = readMigrationFiles({ migrationsFolder });
const prior = 83; // Stop at 0082, before the credited-tally locking migration.
const options = { onnotice: () => {}, connection: { statement_timeout: 15_000 } };
let fresh: postgres.Sql;
let upgrade: postgres.Sql;
let upgradeUrl: string;
let client: typeof import("./client");
let listening: typeof import("../listening/repo");
let images: typeof import("../images/repo");

beforeAll(async () => {
  if (!fixture) return;
  const url = new URL(fixture);
  if (
    url.protocol !== "postgres:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "sonosphere_test" ||
    url.pathname !== "/sonosphere_test" ||
    !url.port ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use a disposable local PostgreSQL instance with the sonosphere_test user and database");
  }
  fresh = postgres(url.href, options);
  const [existing] = await fresh`
    SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')) AS found
  `;
  if (existing?.found) throw new Error("The PostgreSQL fixture must start empty");
  await fresh`CREATE DATABASE sonosphere_test_upgrade TEMPLATE template0`;
  const older = new URL(url);
  older.pathname = "/sonosphere_test_upgrade";
  upgradeUrl = older.href;
  upgrade = postgres(upgradeUrl, options);

  process.env.DATABASE_URL = url.href;
  process.env.DB_POOL = "4";
  process.env.MIGRATIONS = "";
  process.env.PREFLIGHT = "";
  process.env.S3_BUCKET = "";
  process.env.STORAGE_MAX_MB = "0.000015";
  process.env.VALKEY_URL = "";
});

afterAll(async () => {
  await Promise.all([client?.pg.end(), fresh?.end(), upgrade?.end()]);
});

async function migrationCount(conn: postgres.Sql) {
  const [row] = await conn`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
  return row?.count;
}

async function seed(conn: postgres.Sql) {
  await conn.begin(async (tx) => {
    await tx`INSERT INTO users (id, username, username_norm, email, password_hash, registered_at)
      VALUES (1, 'listener', 'listener', 'listener@example.invalid', '', 0)`;
    await tx`INSERT INTO artists (id, name, name_norm, created_at)
      VALUES (1, 'Lead', 'lead', 0), (2, 'Guest', 'guest', 0), (3, 'Other', 'other', 0)`;
    await tx`INSERT INTO albums (id, artist_id, title, title_norm, created_at)
      VALUES (1, 1, 'First', 'first', 0), (2, 3, 'Second', 'second', 0)`;
    await tx`INSERT INTO tracks (id, artist_id, album_id, title, title_norm, created_at)
      VALUES (1, 1, 1, 'Original', 'original', 0), (2, 3, 2, 'Corrected', 'corrected', 0)`;
  });
}

async function tally(conn: postgres.Sql) {
  return [
    ...(await conn`
      SELECT 'artist' AS kind, artist_id AS id, plays::int FROM user_artists WHERE user_id = 1
      UNION ALL SELECT 'album', album_id, plays::int FROM user_albums WHERE user_id = 1
      UNION ALL SELECT 'track', track_id, plays::int FROM user_tracks WHERE user_id = 1
      ORDER BY kind, id
    `),
  ].map(({ kind, id, plays }) => `${kind}:${id}:${plays}`);
}

async function waitForBlocked(
  target: { relation: string } | { advisoryClass: number; object: number },
  minimum: number
) {
  const deadline = Date.now() + 5_000;
  const lock =
    "relation" in target
      ? fresh`relation = to_regclass(${target.relation})`
      : fresh`locktype = 'advisory' AND classid = ${target.advisoryClass}::oid
          AND objid = ${target.object}::oid`;
  while (Date.now() < deadline) {
    const [row] = await fresh`
      SELECT count(*)::int AS count FROM pg_locks
      WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND NOT granted AND ${lock}
    `;
    if (row!.count >= minimum) return;
    await Bun.sleep(20);
  }
  throw new Error(`Expected ${minimum} blocked PostgreSQL sessions on ${JSON.stringify(target)}`);
}

integration(
  "applies the full migration chain on a fresh database with two concurrent starters",
  async () => {
    await Promise.all([applyMigrations(fixture!), applyMigrations(fixture!)]);
    expect(await migrationCount(fresh)).toBe(migrations.length);
  },
  30_000
);

integration(
  "upgrades the 0082 schema with existing credited plays",
  async () => {
    await upgrade.begin(async (tx) => {
      await tx`CREATE SCHEMA drizzle`;
      await tx`CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
      for (const migration of migrations.slice(0, prior)) {
        for (const statement of migration.sql) await tx.unsafe(statement);
        await tx`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${migration.hash}, ${migration.folderMillis})`;
      }
    });
    await seed(upgrade);
    await upgrade`INSERT INTO scrobbles (user_id, track_id, artist_id, album_id, played_at) VALUES (1, 1, 1, 1, 10)`;
    await upgrade`INSERT INTO track_artists (track_id, artist_id, position) VALUES (1, 2, 1)`;
    await upgrade`INSERT INTO tags (id, name, name_norm) VALUES (1, 'rock', 'rock'), (2, 'rockabilly', 'rockabilly')`;
    await upgrade`INSERT INTO images (id, mime, created_at) VALUES ('vote-fixture', 'image/png', 0)`;
    await upgrade`INSERT INTO catalogue_images (id, item_type, item_id, image_id, created_at)
      VALUES (1, 'artist', 1, 'vote-fixture', 0), (2, 'album', 1, 'vote-fixture', 0)`;
    await upgrade`INSERT INTO catalogue_image_votes (entry_id, user_id, value, created_at) VALUES (1, 1, 1, 0)`;
    await upgrade`
      INSERT INTO taggings (user_id, tag_id, item_type, item_id, created_at, weight)
      VALUES (1, 1, 'artist', 1, 0, 5), (NULL, 1, 'artist', 1, 0, 20)
    `;

    await applyMigrations(upgradeUrl);
    expect(await migrationCount(upgrade)).toBe(migrations.length);
    expect([...(await upgrade`SELECT user_id, track_id, played_at FROM user_last_scrobbles`)]).toEqual([
      { user_id: 1, track_id: 1, played_at: 10 },
    ]);
    expect(await tally(upgrade)).toEqual(["album:1:1", "artist:1:1", "artist:2:1", "track:1:1"]);
    expect([...(await upgrade`SELECT id, local_listeners::int FROM artists ORDER BY id`)]).toEqual([
      { id: 1, local_listeners: 1 },
      { id: 2, local_listeners: 1 },
      { id: 3, local_listeners: 0 },
    ]);
    await upgrade`DELETE FROM track_artists WHERE track_id = 1 AND artist_id = 2`;
    expect(await tally(upgrade)).toEqual(["album:1:1", "artist:1:1", "track:1:1"]);
    const [guest] = await upgrade`SELECT local_listeners::int FROM artists WHERE id = 2`;
    expect(guest?.local_listeners).toBe(0);
  },
  30_000
);

integration("backfills tag use counts and maintains them through tagging changes", async () => {
  const counts = async () => (await upgrade`SELECT use_count::int FROM tags ORDER BY id`).map((r) => r.use_count);
  expect(await counts()).toEqual([2, 0]);

  await upgrade`
    INSERT INTO taggings (user_id, tag_id, item_type, item_id, created_at)
    VALUES (1, 1, 'artist', 2, 0), (1, 1, 'artist', 1, 0)
    ON CONFLICT DO NOTHING
  `;
  expect(await counts()).toEqual([3, 0]);

  await upgrade`UPDATE taggings SET tag_id = 2 WHERE item_id = 2`;
  expect(await counts()).toEqual([2, 1]);
  await upgrade`DELETE FROM artists WHERE id = 2`;
  expect(await counts()).toEqual([2, 0]);
  await upgrade`DELETE FROM taggings WHERE user_id IS NULL`;
  expect(await counts()).toEqual([1, 0]);
  await upgrade`TRUNCATE taggings`;
  expect(await counts()).toEqual([0, 0]);
});

integration("backfills image vote counts and maintains them through vote changes and cascades", async () => {
  const counts = async () =>
    (await upgrade`SELECT score, up, down FROM catalogue_images ORDER BY id`).map(({ score, up, down }) => [
      score,
      up,
      down,
    ]);
  expect(await counts()).toEqual([
    [1, 1, 0],
    [0, 0, 0],
  ]);

  await upgrade`INSERT INTO catalogue_image_votes (entry_id, user_id, value, created_at) VALUES (2, 1, 1, 0)`;
  await upgrade`INSERT INTO catalogue_image_votes (entry_id, user_id, value, created_at) VALUES (1, 1, -1, 0)
    ON CONFLICT (entry_id, user_id) DO UPDATE SET value = EXCLUDED.value`;
  expect(await counts()).toEqual([
    [-1, 0, 1],
    [1, 1, 0],
  ]);

  await upgrade`DELETE FROM catalogue_image_votes WHERE entry_id = 2`;
  await upgrade`UPDATE catalogue_image_votes SET entry_id = 2 WHERE entry_id = 1`;
  expect(await counts()).toEqual([
    [0, 0, 0],
    [-1, 0, 1],
  ]);

  await upgrade`INSERT INTO users (id, username, username_norm, email, password_hash, registered_at)
    VALUES (2, 'voter', 'voter', 'voter@example.invalid', '', 0)`;
  await upgrade`INSERT INTO catalogue_image_votes (entry_id, user_id, value, created_at) VALUES (2, 2, 1, 0)`;
  expect(await counts()).toEqual([
    [0, 0, 0],
    [0, 1, 1],
  ]);
  await upgrade`DELETE FROM users WHERE id = 2`;
  expect(await counts()).toEqual([
    [0, 0, 0],
    [-1, 0, 1],
  ]);

  await upgrade`DELETE FROM catalogue_images WHERE id = 2`;
  expect(await counts()).toEqual([[0, 0, 0]]);
  expect(await upgrade`SELECT entry_id FROM catalogue_image_votes`).toHaveLength(0);
});

integration("backfills track search totals and maintains them through tally changes", async () => {
  const totals = async () => [
    ...(await upgrade`SELECT local_listeners::int AS listeners, local_playcount::int AS plays FROM tracks ORDER BY id`),
  ];
  expect(await totals()).toEqual([
    { listeners: 1, plays: 1 },
    { listeners: 0, plays: 0 },
  ]);

  await upgrade`INSERT INTO user_tracks (user_id, track_id, plays) VALUES (1, 2, 3)`;
  expect(await totals()).toEqual([
    { listeners: 1, plays: 1 },
    { listeners: 1, plays: 3 },
  ]);

  await upgrade`UPDATE user_tracks SET plays = 4 WHERE track_id = 2`;
  expect(await totals()).toEqual([
    { listeners: 1, plays: 1 },
    { listeners: 1, plays: 4 },
  ]);

  await upgrade`DELETE FROM user_tracks WHERE track_id = 1`;
  await upgrade`UPDATE user_tracks SET track_id = 1, plays = 5 WHERE track_id = 2`;
  expect(await totals()).toEqual([
    { listeners: 1, plays: 5 },
    { listeners: 0, plays: 0 },
  ]);

  await upgrade`TRUNCATE user_tracks`;
  expect(await totals()).toEqual([
    { listeners: 0, plays: 0 },
    { listeners: 0, plays: 0 },
  ]);
});

integration(
  "serializes credit changes, repairs tallies alongside writes, and refiles conflicting scrobbles",
  async () => {
    await seed(fresh);
    client = await import("./client");
    listening = await import("../listening/repo");
    images = await import("../images/repo");

    let addCredit: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
    try {
      await fresh.begin(async (tx) => {
        await tx`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at)
        VALUES (1, 1, 1, 1, 1, 10)`;
        addCredit = Promise.allSettled([
          fresh`INSERT INTO track_artists (track_id, artist_id, position) VALUES (1, 2, 1)`.execute(),
        ]);
        await waitForBlocked({ advisoryClass: 727007, object: 1 }, 1);
      });
    } finally {
      await addCredit;
    }
    expect(await addCredit).toMatchObject([{ status: "fulfilled" }]);
    expect(await tally(fresh)).toEqual(["album:1:1", "artist:1:1", "artist:2:1", "track:1:1"]);

    await fresh`UPDATE user_artists SET plays = plays + 100 WHERE artist_id = 2`;
    let repairs: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await fresh.begin(async (tx) => {
        await tx`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at)
        VALUES (2, 1, 1, 1, 1, 11), (3, 1, 2, 3, 2, 10)`;
        repairs = Promise.allSettled([listening.verifyTallies(), listening.verifyTallies()]);
        await waitForBlocked({ relation: "scrobbles" }, 2);
      });
    } finally {
      await repairs;
    }
    expect(await repairs).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    expect(await tally(fresh)).toEqual([
      "album:1:2",
      "album:2:1",
      "artist:1:2",
      "artist:2:2",
      "artist:3:1",
      "track:1:2",
      "track:2:1",
    ]);

    const source = await listening.findScrobble(1, 1);
    expect(source).not.toBeNull();
    const changed = await listening.refileScrobbles(source!, {
      scope: "track",
      artist: "Other",
      track: "Corrected",
      album: "Second",
    });
    expect(changed).toMatchObject({ changed: 2, receipt: { removed: 1 } });
    const remaining = await fresh`SELECT id, track_id, played_at FROM scrobbles WHERE user_id = 1 ORDER BY played_at`;
    expect([...remaining]).toEqual([
      { id: 1, track_id: 2, played_at: 10 },
      { id: 2, track_id: 2, played_at: 11 },
    ]);
    expect(await tally(fresh)).toEqual(["album:2:2", "artist:3:2", "track:2:2"]);

    const { undoReceipt } = await import("../listening/receipts");
    await undoReceipt(1, changed.receipt!.id);
    expect(await tally(fresh)).toEqual([
      "album:1:2",
      "album:2:1",
      "artist:1:2",
      "artist:2:2",
      "artist:3:1",
      "track:1:2",
      "track:2:1",
    ]);
    await expect(undoReceipt(1, changed.receipt!.id)).rejects.toMatchObject({ status: 404 });
  },
  30_000
);

integration("bulk-delete undo is owned, atomic on collision, and expires", async () => {
  const { undoReceipt, pruneScrobbleReceipts } = await import("../listening/receipts");
  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at, source, sent_track)
    VALUES (501, 1, 1, 1, 1, 1001, 'fixture', 'Raw title'), (502, 1, 1, 1, 1, 1002, 'fixture', NULL)`;
  const { deleted, receipt } = await listening.deleteScrobbles(1, [501, 502, 502]);
  expect(deleted).toBe(2);
  const id = receipt!.id;
  await expect(undoReceipt(2, id)).rejects.toMatchObject({ status: 404 });
  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, played_at) VALUES (503, 1, 1, 1, 1001)`;
  await expect(undoReceipt(1, id)).rejects.toMatchObject({ status: 409 });
  expect([...(await fresh`SELECT id FROM scrobbles WHERE id IN (501, 502, 503)`)]).toEqual([{ id: 503 }]);
  await fresh`DELETE FROM scrobbles WHERE id = 503`;
  const outcomes = await Promise.allSettled([undoReceipt(1, id), undoReceipt(1, id)]);
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect([...(await fresh`SELECT id, source, sent_track FROM scrobbles WHERE id IN (501, 502) ORDER BY id`)]).toEqual([
    { id: 501, source: "fixture", sent_track: "Raw title" },
    { id: 502, source: "fixture", sent_track: null },
  ]);
  const scoped = await listening.deleteScrobblesBy(1, "track", 1);
  expect(scoped.deleted).toBeGreaterThanOrEqual(2);
  await undoReceipt(1, scoped.receipt!.id);
  const expiring = await listening.deleteScrobbles(1, [501, 502]);
  await fresh`UPDATE scrobble_receipts SET expires_at = 0 WHERE id = ${expiring.receipt!.id}`;
  await expect(undoReceipt(1, expiring.receipt!.id)).rejects.toMatchObject({ status: 404 });
  await pruneScrobbleReceipts(client.db);
  expect(await fresh`SELECT id FROM scrobble_receipts WHERE id = ${expiring.receipt!.id}`).toHaveLength(0);
});

integration("scoped edit receipts span batches and reject subsequent edits even if values match", async () => {
  const { undoReceipt } = await import("../listening/receipts");
  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at)
    SELECT 10000 + n, 1, 1, 1, 1, 10000 + n FROM generate_series(1, 1001) AS n`;
  const source = (await listening.findScrobble(1, 10001))!;
  const edited = await listening.refileScrobbles(source, {
    scope: "track",
    artist: "Other",
    track: "Corrected",
    album: "Second",
  });
  expect(edited.changed).toBeGreaterThanOrEqual(1001);
  await fresh`UPDATE scrobbles SET source = 'changed' WHERE id = 11001`;
  await fresh`UPDATE scrobbles SET source = 'web' WHERE id = 11001`;
  await expect(undoReceipt(1, edited.receipt!.id)).rejects.toMatchObject({ status: 409 });
  const [remaining] =
    await fresh`SELECT count(*)::int AS n FROM scrobbles WHERE id BETWEEN 10001 AND 11001 AND track_id = 2`;
  expect(remaining?.n).toBe(1001);
  const removed = await listening.deleteScrobblesBy(1, "track", 2);
  await undoReceipt(1, removed.receipt!.id);
  const [reinstated] =
    await fresh`SELECT count(*)::int AS n FROM scrobbles WHERE id BETWEEN 10001 AND 11001 AND track_id = 2`;
  expect(reinstated?.n).toBe(1001);
  await fresh`DELETE FROM scrobbles WHERE id BETWEEN 10001 AND 11001`;
});

integration("cleanup finds and removes duplicate, short and date-range plays", async () => {
  listening = await import("../listening/repo");
  await fresh`DELETE FROM scrobbles WHERE user_id = 1`;
  await fresh`INSERT INTO users (id, username, username_norm, email, password_hash, registered_at)
    VALUES (2, 'cleaner', 'cleaner', 'cleaner@example.invalid', '', 0)`;
  await fresh`INSERT INTO tracks (id, artist_id, album_id, title, title_norm, duration, created_at)
    VALUES (3, 1, 1, 'Interlude', 'interlude', 20, 0)`;
  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at) VALUES
    (20001, 1, 1, 1, 1, 2000),
    (20002, 1, 1, 1, 1, 2010),
    (20003, 1, 1, 1, 1, 2200),
    (20004, 1, 1, 1, 1, 2030),
    (20005, 1, 3, 1, 1, 2100),
    (20006, 2, 1, 1, 1, 2010)`;

  expect(await listening.cleanupPreview(1, "duplicates")).toEqual({
    count: 2,
    examples: [
      { id: 20004, track: "Original", artist: "Lead", playedAt: 2030 },
      { id: 20002, track: "Original", artist: "Lead", playedAt: 2010 },
    ],
  });
  expect(await listening.deleteCleanupScrobbles(1, "duplicates")).toBe(2);
  expect(await listening.cleanupPreview(1, "duplicates")).toEqual({ count: 0, examples: [] });
  expect([...(await fresh`SELECT id FROM scrobbles WHERE user_id = 1 ORDER BY id`)]).toEqual([
    { id: 20001 },
    { id: 20003 },
    { id: 20005 },
  ]);

  expect(await listening.cleanupPreview(1, "short")).toEqual({
    count: 1,
    examples: [{ id: 20005, track: "Interlude", artist: "Lead", playedAt: 2100 }],
  });
  expect(await listening.deleteCleanupScrobbles(1, "short")).toBe(1);

  expect(await listening.cleanupPreview(1, "range", { from: 1990, to: 2200 })).toEqual({
    count: 1,
    examples: [{ id: 20001, track: "Original", artist: "Lead", playedAt: 2000 }],
  });
  expect(await listening.deleteCleanupScrobbles(1, "range", { from: 1990, to: 2200 })).toBe(1);
  expect(await listening.cleanupPreview(1, "range", { from: 1990, to: 2200 })).toEqual({
    count: 0,
    examples: [],
  });

  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, album_id, played_at)
    SELECT 30000 + n, 1, 3, 1, 1, 30000 + n FROM generate_series(1, 1001) AS n`;
  expect(await listening.deleteCleanupScrobbles(1, "range", { from: 30000, to: 40000 })).toBe(1001);

  expect([...(await fresh`SELECT id FROM scrobbles WHERE user_id = 1 ORDER BY id`)]).toEqual([{ id: 20003 }]);
  expect([...(await fresh`SELECT id FROM scrobbles WHERE user_id = 2`)]).toEqual([{ id: 20006 }]);

  await fresh`DELETE FROM scrobbles WHERE user_id IN (1, 2)`;
  await fresh`DELETE FROM users WHERE id = 2`;
  await fresh`DELETE FROM tracks WHERE id = 3`;
});

integration("people's latest tracks follow scrobble changes and current privacy", async () => {
  const { lastTracks } = await import("../users/repo");
  await fresh`INSERT INTO users (id, username, username_norm, email, password_hash, registered_at)
    VALUES (2, 'another', 'another', 'another@example.invalid', '', 0)`;
  await fresh`INSERT INTO scrobbles (id, user_id, track_id, artist_id, played_at)
    VALUES (100, 2, 1, 1, 30), (101, 2, 2, 3, 30), (102, 2, 1, 1, 20)`;
  expect((await lastTracks([2])).get(2)).toEqual({ title: "Corrected", artist: "Other", playedAt: 30 });

  await fresh`UPDATE scrobbles SET played_at = 40 WHERE id = 102`;
  expect((await lastTracks([2])).get(2)).toEqual({ title: "Original", artist: "Lead", playedAt: 40 });
  await fresh`DELETE FROM scrobbles WHERE id IN (101, 102)`;
  expect((await lastTracks([2])).get(2)).toEqual({ title: "Original", artist: "Lead", playedAt: 30 });

  for (const field of ["private_listening", "hide_recent", "banned"]) {
    await fresh`UPDATE users SET ${fresh(field)} = true WHERE id = 2`;
    expect((await lastTracks([2])).has(2)).toBe(false);
    await fresh`UPDATE users SET ${fresh(field)} = false WHERE id = 2`;
  }
  expect((await lastTracks([2])).has(2)).toBe(true);
  await fresh`DELETE FROM scrobbles WHERE user_id = 2`;
  expect((await lastTracks([2])).has(2)).toBe(false);
});

integration(
  "concurrent GIF uploads cannot overspend the site storage quota",
  async () => {
    const bytes = Buffer.from("47494638396101000100", "hex");
    const results = await Promise.allSettled([images.saveGif(bytes, 1), images.saveGif(bytes, 1)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({ status: 503, key: "pictureUploadsPausedNow" });
    expect(await images.bytesBy(1)).toBe(bytes.length);
    const [storage] = await fresh`SELECT sum(used)::int AS used FROM site_storage`;
    expect(storage).toEqual({ used: bytes.length });
  },
  15_000
);

integration("retries a real serialization failure and rolls back the failed attempt", async () => {
  await fresh`CREATE TABLE retry_fixture (id int PRIMARY KEY, value int NOT NULL)`;
  await fresh`INSERT INTO retry_fixture VALUES (1, 0), (2, 0)`;
  let attempts = 0;
  const result = await client.transactRetry(async (tx) => {
    attempts++;
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    await tx.execute(sql`SELECT value FROM retry_fixture WHERE id = 1`);
    await tx.execute(sql`UPDATE retry_fixture SET value = value + 1 WHERE id = 2`);
    if (attempts === 1) await fresh`UPDATE retry_fixture SET value = 10 WHERE id = 1`;
    await tx.execute(sql`UPDATE retry_fixture SET value = value + 1 WHERE id = 1`);
    return "committed";
  });
  expect(result).toBe("committed");
  expect(attempts).toBe(2);
  const rows = await fresh`SELECT value FROM retry_fixture ORDER BY id`;
  expect(rows.map((row) => row.value)).toEqual([11, 1]);

  let invalidAttempts = 0;
  await expect(
    client.transactRetry(async (tx) => {
      invalidAttempts++;
      await tx.execute(sql`INSERT INTO retry_fixture VALUES (1, 0)`);
    })
  ).rejects.toMatchObject({ cause: { code: "23505" } });
  expect(invalidAttempts).toBe(1);
});
