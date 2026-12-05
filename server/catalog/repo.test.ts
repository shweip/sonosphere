import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { users } from "../db/schema";
import type { Tx } from "../db/client";

type Query = { sql: string; params: unknown[] };

const state = {
  rows: [] as unknown[][],
  queries: [] as Query[],
  events: [] as string[],
  lineups: new Map<number, unknown[]>(),
  cosmeticCalls: 0,
  credits: null as boolean | null,
  comment: "",
  creditAsks: [] as { recordings: string[]; mbid: string }[],
};

const base = drizzle(async (query, params) => {
  state.queries.push({ sql: query, params });
  return { rows: state.rows.shift() ?? [] };
});
const conn = Object.assign(base, {
  transaction: async <T>(job: (inner: typeof base) => Promise<T>): Promise<T> => {
    state.events.push("begin");
    try {
      const result = await job(base);
      state.events.push("commit");
      return result;
    } catch (error) {
      state.events.push("rollback");
      throw error;
    }
  },
});

mock.module("../db/client", () => ({
  db: conn,
  transact: async <T>(job: (tx: Tx) => Promise<T>): Promise<T> => job(conn as unknown as Tx),
}));
mock.module("../listening/loved", () => ({
  lovedBy: () => sql<number>`1`,
}));
mock.module("../users/repo", () => ({
  openListener: () => sql`true`,
  publicCols: { id: users.id, username: users.username },
}));
mock.module("../users/appearance", () => ({
  withCosmetics: async <T>(rows: T[]): Promise<T[]> => {
    state.cosmeticCalls++;
    return rows;
  },
}));
const mbdb = {
  mbdbOn: false,
  creditsAny: async (recordings: string[], mbid: string) => {
    state.creditAsks.push({ recordings, mbid });
    return state.credits;
  },
  artistComment: async () => state.comment,
};
mock.module("../metadata/mbdb", () => mbdb);
mock.module("../events/lineup", () => ({
  eventLineups: async (ids: number[]) => {
    state.events.push(`lineups:${ids.join(",")}`);
    return state.lineups;
  },
}));

const repo = await import("./repo");

beforeEach(() => {
  state.rows = [];
  state.queries = [];
  state.events = [];
  state.lineups = new Map();
  state.cosmeticCalls = 0;
  state.credits = null;
  state.comment = "";
  state.creditAsks = [];
});

test("findArtist matches one normalized name directly", async () => {
  state.rows = [[[3, "Radiohead", "radiohead"]]];

  expect((await repo.findArtist("Radiohead"))?.id).toBe(3);

  const [query] = state.queries;
  expect(query!.sql).toContain('"artists"."name_norm" =');
  expect(query!.sql).not.toContain("order by");
  expect(query!.params).toEqual(["radiohead", 1]);
});

test("findArtist accepts either spelling but prefers the exact one", async () => {
  state.rows = [[[3, "The Beatles", "the beatles"]], []];
  expect((await repo.findArtist("beatles", "The Beatles"))?.id).toBe(3);

  expect(state.queries).toHaveLength(2);
  expect(state.queries[0]!.sql).not.toContain("in (");
  expect(state.queries[0]!.params).toEqual(["beatles", 1]);
  expect(state.queries[1]!.params).toEqual(["the beatles", 1]);

  state.queries = [];
  state.rows = [[], [[4, "The Beatles", "the beatles"]]];
  expect((await repo.findArtist("beatles", "The Beatles"))?.id).toBe(4);
});

test("findArtists de-duplicates names and returns a map keyed by normalized name", async () => {
  state.rows = [
    [
      [3, "A", "a", null],
      [4, "B", "b", "cover"],
    ],
  ];

  const found = await repo.findArtists(["A", " a ", "B", "a"]);

  expect([...found.keys()]).toEqual(["a", "b"]);
  expect(found.get("a")!.id).toBe(3);
  expect(found.get("b")!.imageId).toBe("cover");
  const [query] = state.queries;
  expect(query!.sql).toContain('"image_id"');
  expect(query!.sql).not.toContain('"artists"."mbid"');
  expect(query!.params).toEqual(["a", "b"]);
});

test("findArtists skips the query when nothing is requested", async () => {
  expect(await repo.findArtists([])).toEqual(new Map());
  expect(state.queries).toEqual([]);
});

test("findAlbum, findTrack and findTag normalize the lookup", async () => {
  state.rows = [[[5, 3, "Album", "album"]]];
  expect((await repo.findAlbum("Artist", "Album"))?.title).toBe("Album");
  expect(state.queries[0]!.sql).toContain('inner join "artists"');
  expect(state.queries[0]!.params).toEqual(["artist", "album", 1]);

  state.queries = [];
  state.rows = [[[9, 3, "Track", "track"]]];
  expect((await repo.findTrack("Artist", "Track"))?.title).toBe("Track");
  expect(state.queries[0]!.sql).toContain('left join "albums"');
  expect(state.queries[0]!.sql).toContain('"albums"."image_id"');
  expect(state.queries[0]!.params).toEqual(["artist", "track", 1]);

  state.queries = [];
  state.rows = [[[4, "shoegaze", "shoegaze"]]];
  expect((await repo.findTag("Shoegaze"))?.name).toBe("shoegaze");
  expect(state.queries[0]!.params).toEqual(["shoegaze", 1]);

  state.rows = [];
  expect(await repo.findTag("unknown")).toBeNull();
});

test("findItem dispatches to the table of the requested type", async () => {
  expect(repo.ITEM_TYPES).toEqual(["artist", "album", "track", "tag", "user", "event", "journal"]);

  state.rows = [[[5, 3, "Album"]]];
  expect((await repo.findItem("album", 5))?.title).toBe("Album");
  expect(state.queries[0]!.sql).toContain('from "albums"');

  const member: Partial<typeof users.$inferSelect> = { id: 7, username: "member", badgeOrder: [] };
  const columns = Object.keys(getTableColumns(users)) as (keyof typeof member)[];
  state.rows = [[columns.map((column) => member[column] ?? null)]];
  expect((await repo.findItem("user", 7))?.username).toBe("member");
  expect(state.queries[1]!.sql).toContain('from "users"');

  state.rows = [];
  expect(await repo.findItem("track", 99)).toBeNull();
});

test("albumReleaseDates only returns albums with a release date", async () => {
  expect(await repo.albumReleaseDates([])).toEqual(new Map());
  expect(state.queries).toEqual([]);

  state.rows = [
    [
      [1, "2020-01-01"],
      [2, null],
    ],
  ];
  expect(await repo.albumReleaseDates([1, 2])).toEqual(new Map([[1, "2020-01-01"]]));
  expect(state.queries[0]!.params).toEqual([1, 2]);
});

test("singleAlbumIds returns only candidates classified as singles", async () => {
  expect(await repo.singleAlbumIds([])).toEqual(new Set());
  expect(state.queries).toEqual([]);

  state.rows = [[[3]]];
  expect(await repo.singleAlbumIds([3, 4])).toEqual(new Set([3]));
  expect(state.queries[0]!.sql).toContain('"albums"."release_type" =');
  expect(state.queries[0]!.params).toEqual([3, 4, "single"]);
});

test("releaseDates includes albums without a date", async () => {
  expect(await repo.releaseDates([])).toEqual(new Map());

  state.rows = [
    [
      [1, "2020-01-01"],
      [2, null],
    ],
  ];
  expect(await repo.releaseDates([1, 2])).toEqual(
    new Map([
      [1, "2020-01-01"],
      [2, null],
    ])
  );
});

test("popularAlbums counts listeners and track sizes and excludes singles", async () => {
  state.rows = [[[5, "Album", "cover", "2020-01-01", "Artist", 8, 3]]];

  const rows = await repo.popularAlbums(3, false, 8);

  expect(rows[0]).toMatchObject({ id: 5, title: "Album", listeners: 8, trackCount: 3 });
  const [query] = state.queries;
  expect(query!.sql).toContain('from "albums"');
  expect(query!.sql).toContain('"albums"."release_type" is null');
  expect(query!.sql).toContain("order by");
  expect(query!.params).toContain(3);
  expect(query!.params).toContain(8);
});

test("popularAlbums can be limited to singles", async () => {
  state.rows = [[]];

  await repo.popularAlbums(3, true, 4);

  const [query] = state.queries;
  expect(query!.sql).toContain('"albums"."release_type" =');
  expect(query!.params).toContain("single");
});

test("popularAlbums shares aggregates built once for the artist", async () => {
  const aggregates = repo.albumAggregates(3);
  state.rows = [[], []];

  await repo.popularAlbums(3, false, 8, aggregates);
  await repo.popularAlbums(3, true, 4, aggregates);

  expect(state.queries).toHaveLength(2);
  for (const query of state.queries) {
    expect(query.sql).toContain("album_totals");
    expect(query.sql).toContain("album_sizes");
  }
});

test("discography includes play counts, listeners, the total and the paging window", async () => {
  state.rows = [[[5, "Album", null, null, "Artist", 12, 8, 3, 9]]];

  const { items, total } = await repo.discography(3, false, 10, 20);

  expect(items[0]).toMatchObject({ id: 5, playcount: 12, listeners: 8, trackCount: 3 });
  expect(items[0]).not.toHaveProperty("total");
  expect(total).toBe(9);
  const [query] = state.queries;
  expect(query!.sql.toLowerCase()).toContain("count(*) over ()");
  expect(query!.sql).toContain("offset");
  expect(query!.params.slice(-2)).toEqual([10, 20]);
});

test("discography reports a zero total when the page is empty", async () => {
  state.rows = [[]];

  expect(await repo.discography(3, false, 10, 20)).toEqual({ items: [], total: 0 });
});

test("latestAlbum returns the newest dated album or null", async () => {
  state.rows = [[[5, "Album", "cover", "2024-01-01", "Artist"]]];

  expect((await repo.latestAlbum(3, "Artist"))?.id).toBe(5);
  const [query] = state.queries;
  expect(query!.sql).toContain('"albums"."release_date" is not null');
  expect(query!.sql).toContain('"albums"."release_date" desc');
  expect(query!.sql).not.toContain('inner join "artists"');
  expect(query!.params).toEqual(["Artist", 3, 1]);

  state.rows = [];
  expect(await repo.latestAlbum(3, "Artist")).toBeNull();
});

test("otherAlbums excludes the current album and orders by listeners", async () => {
  state.rows = [[[6, "Other", null, "Artist", 4]]];

  const rows = await repo.otherAlbums(3, 5, 6, "Artist");

  expect(rows).toEqual([{ id: 6, title: "Other", image: null, artist: "Artist", listeners: 4 }]);
  const [query] = state.queries;
  expect(query!.sql).toContain('"albums"."id" <>');
  expect(query!.sql).toContain("album_totals");
  expect(query!.sql).not.toContain('inner join "artists"');
  expect(query!.params).toEqual(["Artist", 3, 3, 5, 6]);
});

test("albumCount and trackCount read a single count and default to zero", async () => {
  state.rows = [[[9]]];
  expect(await repo.albumCount(3, false)).toBe(9);
  expect(state.queries[0]!.sql).toContain('count(*) from "albums"');

  state.rows = [[[20]]];
  expect(await repo.trackCount(3)).toBe(20);
  expect(state.queries[1]!.sql).toContain('count(*) from "tracks"');

  state.rows = [];
  expect(await repo.albumCount(3, true)).toBe(0);
  state.rows = [];
  expect(await repo.trackCount(3)).toBe(0);
});

test("trackList adds per-track stats, loves and album-specific listening in position order", async () => {
  state.rows = [
    [
      [1, 11, "One", 200, 10, 5, 1, true],
      [2, 12, "Two", 100, 4, 2, 1, false],
    ],
  ];

  const rows = await repo.trackList(5, 7);

  expect(rows).toEqual([
    { position: 1, id: 11, title: "One", duration: 200, playcount: 10, listeners: 5, loved: 1, listened: true },
    { position: 2, id: 12, title: "Two", duration: 100, playcount: 4, listeners: 2, loved: 1, listened: false },
  ]);
  const [query] = state.queries;
  expect(query!.sql).toContain('from "album_tracks"');
  expect(query!.sql).toContain('"tracks"."base_playcount" + "tracks"."local_playcount"');
  expect(query!.sql).toContain('"tracks"."base_listeners" + "tracks"."local_listeners"');
  expect(query!.sql).not.toContain('"user_tracks"');
  expect(query!.sql).toContain('"scrobbles"."track_id" = "tracks"."id"');
  expect(query!.sql).toContain('order by "album_tracks"."position"');
  expect(query!.sql).toContain("limit");
  expect(query!.params).toEqual([7, 5, 5, 200]);
});

test("albumsWithTrack returns each album with the artist label", async () => {
  state.rows = [
    [
      [5, "Album", "cover"],
      [6, "Single", null],
    ],
  ];

  expect(await repo.albumsWithTrack(11, "Artist")).toEqual([
    { id: 5, title: "Album", image: "cover", artist: "Artist" },
    { id: 6, title: "Single", image: null, artist: "Artist" },
  ]);
  expect(state.queries[0]!.sql).toContain('from "album_tracks"');
  expect(state.queries[0]!.sql).toContain("nulls last");
  expect(state.queries[0]!.sql).toContain("limit");
  expect(state.queries[0]!.params).toEqual([11, 24]);
});

test("trackEngagement reads plays, the viewer's love and the total loves in one query", async () => {
  state.rows = [[[4, true, 7]]];

  expect(await repo.trackEngagement(11, 7)).toEqual({ plays: 4, loved: true, loves: 7 });

  const [query] = state.queries;
  expect(query!.sql.toLowerCase()).toContain("coalesce(sum(");
  expect(query!.sql.toLowerCase()).toContain("exists (");
  expect(query!.sql.toLowerCase()).toContain('from "loved_tracks"');
  expect(state.queries).toHaveLength(1);

  state.rows = [];
  expect(await repo.trackEngagement(11, 0)).toEqual({ plays: 0, loved: false, loves: 0 });
});

test("guestsOn returns credited names in position order", async () => {
  state.rows = [[["First Guest"], ["Second Guest"]]];

  expect(await repo.guestsOn(11)).toEqual(["First Guest", "Second Guest"]);
  expect(state.queries[0]!.sql).toContain('from "track_artists"');
  expect(state.queries[0]!.sql).toContain('"track_artists"."position"');
  expect(state.queries[0]!.params).toEqual([11]);
});

test("hasLoved reads the viewer's loves", async () => {
  state.rows = [[[1]]];
  expect(await repo.hasLoved(7, 11)).toBe(true);
  expect(state.queries[0]!.params).toEqual([7, 11, 1]);

  state.rows = [];
  expect(await repo.hasLoved(7, 11)).toBe(false);
});

test("topListeners reads the tally of the requested kind", async () => {
  for (const [kind, table] of [
    ["artist", "user_artists"],
    ["album", "user_albums"],
    ["track", "user_tracks"],
  ] as const) {
    state.queries = [];
    state.rows = [[[7, "member", 42]]];

    const rows = await repo.topListeners(kind, 3, 8);

    expect(rows as unknown).toEqual([{ id: 7, username: "member", playcount: 42 }]);
    const [query] = state.queries;
    expect(query!.sql).toContain(`from "${table}"`);
    expect(query!.sql.toLowerCase()).toContain("order by");
    expect(query!.params.at(0)).toBe(3);
    expect(query!.params.at(-1)).toBe(8);
  }
  expect(state.cosmeticCalls).toBe(3);
});

test("eventsWithArtist adds the lineup and the viewer's answer", async () => {
  state.rows = [
    [
      [
        8,
        "Show",
        "Venue",
        "City",
        "US",
        1_000,
        null,
        true,
        "Description",
        "https://example.test",
        "creator",
        "manual",
        3,
        4,
        "going",
      ],
    ],
  ];
  state.lineups = new Map([[8, [{ name: "Artist", image: null }]]]);

  const rows = await repo.eventsWithArtist(3, 500, 7, 4);

  expect(rows).toEqual([
    {
      id: 8,
      title: "Show",
      venue: "Venue",
      city: "City",
      country: "US",
      startsAt: 1_000,
      timezone: null,
      timeKnown: true,
      description: "Description",
      url: "https://example.test",
      creator: "creator",
      source: "manual",
      going: 3,
      interested: 4,
      status: "going",
      artists: [{ name: "Artist", image: null }],
    },
  ]);
  expect(state.queries[0]!.sql.toLowerCase()).toContain("filter (where");
  expect(state.queries[0]!.sql).toContain('"answers" on');
  expect(state.queries[0]!.params).toEqual(expect.arrayContaining([500, 3, 7, 4]));
  expect(state.events).toContain("lineups:8");
});

test("getOrCreateArtistTx returns an existing artist of the same name", async () => {
  state.rows = [[[3, null]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist")).toBe(3);
  expect(state.queries).toHaveLength(1);
});

test("getOrCreateArtistTx creates a new artist and reports the new id", async () => {
  state.rows = [[], [[11]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "  New Artist  ")).toBe(11);

  expect(state.queries).toHaveLength(2);
  const insert = state.queries[1]!;
  expect(insert.sql).toContain('insert into "artists"');
  expect(insert.params[0]).toBe("New Artist");
  expect(insert.params[1]).toBe("new artist");
  expect(insert.params[2]).toBe("");
  expect(typeof insert.params[3]).toBe("number");
});

test("getOrCreateArtistTx reuses the artist already known by MusicBrainz id", async () => {
  state.rows = [[], [[8]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist", "mbid-a")).toBe(8);
  expect(state.queries).toHaveLength(2);
  expect(state.queries[1]!.sql).toContain('"artists"."mbid" =');
});

test("getOrCreateArtistTx claims an id for a name it already has", async () => {
  state.rows = [[[3, null]], [], [[3]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist", "mbid-a")).toBe(3);
  expect(state.events).toEqual(["begin", "commit"]);
  expect(state.queries[2]!.sql).toContain('update "artists"');
});

test("getOrCreateArtistTx takes the winner of an MBID update race", async () => {
  state.rows = [[[3, null]], [], [], [[8]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist", "mbid-a")).toBe(8);

  expect(state.queries).toHaveLength(5);
  expect(state.queries[2]!.sql).toContain('update "artists"');
  expect(state.queries[4]!.sql).toContain('"artists"."mbid" =');
});

test("getOrCreateArtistTx resolves an artist that won the insert race", async () => {
  state.rows = [[], [], [], [[8]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist", "mbid-a")).toBe(8);

  expect(state.queries).toHaveLength(4);
  expect(state.queries[3]!.sql).toContain('"artists"."mbid" =');
});

test("getOrCreateArtistTx keeps the existing artist when MusicBrainz is off", async () => {
  state.rows = [[[3, "mbid-old"]], []];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist", "mbid-new")).toBe(3);
  expect(state.queries).toHaveLength(2);
});

test("getOrCreateArtistTx takes an artist created by a concurrent caller", async () => {
  state.rows = [[], [], [[8]]];

  expect(await repo.getOrCreateArtistTx(conn as unknown as Tx, "Artist")).toBe(8);
  expect(state.queries[1]!.sql).toContain("on conflict do nothing");
  expect(state.queries[2]!.sql).toContain('from "artists"');
});

test("getOrCreateArtistIdsTx resolves names in bulk and keeps their order", async () => {
  expect(await repo.getOrCreateArtistIdsTx(conn as unknown as Tx, [])).toEqual([]);
  expect(state.queries).toEqual([]);

  state.rows = [
    [
      [1, "a"],
      [2, "b"],
    ],
  ];
  expect(await repo.getOrCreateArtistIdsTx(conn as unknown as Tx, ["A", " b ", "a"])).toEqual([1, 2, 1]);
});

test("getOrCreateArtistIdsTx creates only the missing names", async () => {
  state.rows = [[[1, "a"]], [[2, "b"]]];

  expect(await repo.getOrCreateArtistIdsTx(conn as unknown as Tx, ["A", "B"])).toEqual([1, 2]);

  const insert = state.queries[1]!;
  expect(insert.sql).toContain('insert into "artists"');
  expect(insert.params[0]).toBe("B");
  expect(insert.params[1]).toBe("b");
});

test("getOrCreateAlbumTx reuses a known album or a folded title", async () => {
  state.rows = [[[5, 0]]];
  expect(await repo.getOrCreateAlbumTx(conn as unknown as Tx, 3, "Album")).toBe(5);
  expect(state.queries[0]!.sql).toContain('from "albums"');
  expect(state.queries[0]!.sql).toContain('from "album_folds"');

  state.rows = [[[7, 1]]];
  expect(await repo.getOrCreateAlbumTx(conn as unknown as Tx, 3, "Old Title")).toBe(7);
  expect(state.queries[1]!.sql).toContain("union all");
});

test("getOrCreateAlbumTx creates an album and recovers from a conflict", async () => {
  state.rows = [[], [[9]]];
  expect(await repo.getOrCreateAlbumTx(conn as unknown as Tx, 3, "Album", "2020-01-01")).toBe(9);
  const insert = state.queries[1]!;
  expect(insert.sql).toContain('insert into "albums"');
  expect(insert.params.slice(0, 4)).toEqual([3, "Album", "album", "2020-01-01"]);

  state.rows = [[], [], [[9, 0]]];
  expect(await repo.getOrCreateAlbumTx(conn as unknown as Tx, 3, "Album")).toBe(9);
  expect(state.queries[4]!.sql).toContain('from "albums"');
});

test("getOrCreateAlbumTx reports an album that vanished after a conflict", async () => {
  state.rows = [[], [], []];

  await expect(repo.getOrCreateAlbumTx(conn as unknown as Tx, 3, "Album")).rejects.toThrow(
    "Album disappeared after concurrent creation"
  );
});

test("getOrCreateTrackTx creates a track without an album", async () => {
  state.rows = [[], [[11]]];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 200)).toBe(11);

  const insert = state.queries[1]!;
  expect(insert.sql).toContain('insert into "tracks"');
  expect(insert.params.slice(0, 4)).toEqual([3, "Track", "track", 200]);
});

test("getOrCreateTrackTx fills in a missing duration", async () => {
  state.rows = [[[11, null, 0, false]], []];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 200)).toBe(11);

  expect(state.queries).toHaveLength(2);
  expect(state.queries[1]!.sql).toContain('update "tracks"');
  expect(state.queries[1]!.params).toEqual([200, 11, 0]);
});

test("getOrCreateTrackTx does not re-list a track already on the album", async () => {
  state.rows = [[[11, 5, 200, true]]];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 0, 5)).toBe(11);
  expect(state.queries).toHaveLength(1);
});

test("getOrCreateTrackTx respects a locked album track list", async () => {
  state.rows = [[[11, 5, 200, false]], [[true]]];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 0, 5)).toBe(11);
  expect(state.queries).toHaveLength(2);
  expect(state.queries[1]!.sql).toContain("for no key update");
});

test("getOrCreateTrackTx attaches an album and lists the track at the requested position", async () => {
  state.rows = [[[11, null, 200, false]], [[false]], [], []];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 0, 8, 4)).toBe(11);

  expect(state.queries[2]!.sql).toContain('update "tracks"');
  expect(state.queries[2]!.params).toEqual([8, 11]);
  const list = state.queries[3]!;
  expect(list.sql).toContain('insert into "album_tracks"');
  expect(list.params).toEqual([8, 11, 4]);
});

test("getOrCreateTracksTx resolves existing tracks and files new ones in bulk", async () => {
  state.rows = [[[11, 3, "old", null, 0]], [[12, 3, "new", 5, 200]], [], [], [[5, false]], [], [[5, 4]], []];

  const ids = await repo.getOrCreateTracksTx(conn as unknown as Tx, [
    { artistId: 3, title: "Old", duration: 100, albumId: 5 },
    { artistId: 3, title: "New", duration: 200, albumId: 5 },
  ]);

  expect(ids).toEqual([11, 12]);
  const sql = state.queries.map((query) => query.sql);
  expect(sql[0]).toContain('from "tracks"');
  expect(sql[1]).toContain('insert into "tracks"');
  expect(sql[2]!.toLowerCase()).toContain('update "tracks" set duration');
  expect(sql[3]!.toLowerCase()).toContain('update "tracks" set album_id');
  expect(sql[7]).toContain('insert into "album_tracks"');
  expect(state.queries[7]!.params).toEqual([5, 11, 5, 5, 12, 6]);
});

test("getOrCreateTracksTx skips listing on a locked album", async () => {
  state.rows = [[[11, 3, "old", 5, 100]], [[5, true]], [], []];

  const ids = await repo.getOrCreateTracksTx(conn as unknown as Tx, [{ artistId: 3, title: "Old", albumId: 5 }]);

  expect(ids).toEqual([11]);
  expect(state.queries.some((query) => query.sql.includes('insert into "album_tracks"'))).toBe(false);
});

test("getOrCreateTracksTx re-reads a track created by a concurrent caller", async () => {
  state.rows = [[], [], [[11, 3, "new", null, 0]], [], [], [[5, 11]], []];

  const ids = await repo.getOrCreateTracksTx(conn as unknown as Tx, [{ artistId: 3, title: "New", albumId: 5 }]);

  expect(ids).toEqual([11]);
  expect(state.queries[1]!.sql).toContain('insert into "tracks"');
  expect(state.queries[2]!.sql).toContain('from "tracks"');
  expect(state.queries.some((query) => query.sql.includes('insert into "album_tracks"'))).toBe(false);
});

test("getOrCreateTrackTx appends to the end of a new album's list", async () => {
  state.rows = [[], [[11]], [[false]], [[4]], []];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 200, 9)).toBe(11);

  expect(state.queries[3]!.sql.toLowerCase()).toContain("coalesce(max(");
  const list = state.queries[4]!;
  expect(list.sql).toContain('insert into "album_tracks"');
  expect(list.params).toEqual([9, 11, 5]);
});

test("getOrCreateTrackTx does not list a track on a locked new album", async () => {
  state.rows = [[], [[11]], [[true]]];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track", 200, 10)).toBe(11);
  expect(state.queries).toHaveLength(3);
});

test("getOrCreateTrackTx reports a track that vanished after a conflict", async () => {
  state.rows = [[], []];

  await expect(repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Track")).rejects.toThrow(
    "Track disappeared after concurrent creation"
  );
});

test("resolveTrackTx reuses resolved artists and albums and credits a guest", async () => {
  state.rows = [[[11, 5, 200, true]], []];

  const cache = {
    artists: new Map([
      ["artist\nmbid-a", 3],
      ["guest\n", 8],
    ]),
    albums: new Map([[JSON.stringify([3, "album"]), 5]]),
  };

  expect(
    await repo.resolveTrackTx(
      conn as unknown as Tx,
      { artist: "Artist", artistMbid: "mbid-a", track: "Track", album: "Album", guests: ["Guest"] },
      { credits: new Map(), comments: new Map() },
      cache
    )
  ).toEqual({ artistId: 3, trackId: 11, albumId: 5 });

  const credit = state.queries.find((query) => query.sql.includes('insert into "track_artists"'))!;
  expect(credit.params).toEqual([11, 8, 1]);
  expect(state.queries.some((query) => query.sql.includes("SET LOCAL statement_timeout = 60000"))).toBe(true);
});

test("getOrCreateTrackTx reuses the next album position within a transaction", async () => {
  state.rows = [[], [[11]], [[false]], [[4]], [], [], [[12]], []];

  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "One", 200, 6)).toBe(11);
  expect(await repo.getOrCreateTrackTx(conn as unknown as Tx, 3, "Two", 200, 6)).toBe(12);

  const maxLookups = state.queries.filter((query) => query.sql.toLowerCase().includes("coalesce(max("));
  expect(maxLookups).toHaveLength(1);
  const locks = state.queries.filter((query) => query.sql.toLowerCase().includes("for no key update"));
  expect(locks).toHaveLength(1);
  expect(
    state.queries.filter((query) => query.sql.includes('insert into "album_tracks"')).map((query) => query.params)
  ).toEqual([
    [6, 11, 5],
    [6, 12, 6],
  ]);
});

test("resolveTrackTx resolves uncached guests in one bulk lookup", async () => {
  state.rows = [
    [[11, null, 200, false]],
    [],
    [
      [8, "guest one"],
      [9, "guest two"],
    ],
    [],
  ];
  const cache = { artists: new Map([["artist\n", 3]]), albums: new Map() };

  expect(
    await repo.resolveTrackTx(
      conn as unknown as Tx,
      { artist: "Artist", track: "Track", guests: ["Guest One", "Guest Two"] },
      { credits: new Map(), comments: new Map() },
      cache
    )
  ).toEqual({ artistId: 3, trackId: 11, albumId: null });

  const credit = state.queries.find((query) => query.sql.includes('insert into "track_artists"'))!;
  expect(credit.params).toEqual([11, 8, 1, 11, 9, 2]);
});

test("resolveTrackTx skips a guest that is the lead artist", async () => {
  state.rows = [[[11, 3, 200, true]]];

  const cache = {
    artists: new Map([
      ["artist\n", 3],
      ["artist\n", 3],
    ]),
    albums: new Map(),
  };

  expect(
    await repo.resolveTrackTx(
      conn as unknown as Tx,
      { artist: "Artist", track: "Track", guests: ["Artist"] },
      { credits: new Map(), comments: new Map() },
      cache
    )
  ).toEqual({ artistId: 3, trackId: 11, albumId: 3 });

  expect(state.queries).toHaveLength(1);
});

test("withArtistEvidence runs the job with empty caches", async () => {
  const result = await repo.withArtistEvidence(async (evidence) => ({
    credits: evidence.credits.size,
    comments: evidence.comments.size,
  }));

  expect(result).toEqual({ credits: 0, comments: 0 });
});
