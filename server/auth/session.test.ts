import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { users } from "../db/schema";
import type { Viewer } from "../http";

type Query = { sql: string; params: unknown[] };

const baseUser = {
  id: 7,
  username: "member",
  usernameFont: "default" as const,
  profileAccent: null,
  profileAccentEnd: null,
  usernameNorm: "member",
  usernameChangeAfter: 0,
  email: "member@example.test",
  passwordHash: "hash",
  realname: "",
  pronouns: "",
  about: "",
  country: "",
  profileLinks: "[]",
  countryCode: "",
  badgeOrder: [],
  imageId: null,
  bannerId: null,
  hideRecent: false,
  privateListening: false,
  scrobblesPausedUntil: null,
  shoutsEnabled: true,
  showCosmetics: true,
  useProfileTheme: false,
  notifyPopups: true,
  unreadNotifications: 0,
  seenCountry: null as string | null,
  seenRegion: null as string | null,
  seenAt: null as number | null,
  registeredAt: 0,
  isAdmin: false,
  suspended: false,
  role: "user",
  banned: false,
  bannedAt: null,
  banReason: "",
  dmPolicy: "requests",
  dmMuted: false,
  emailVerifiedAt: 1,
  purgeWarnedAt: null,
  emailNotify: "instant",
  emailMuted: "",
  theme: "system",
  locale: "en",
  playbackOrder: "youtube",
  digestAt: null,
};
const userOrder = Object.keys(getTableColumns(users)) as (keyof typeof baseUser)[];
const userRow = (overrides: Partial<typeof baseUser> = {}) =>
  userOrder.map((key) => (overrides as typeof baseUser)[key] ?? baseUser[key]);

const state = {
  session: { ...baseUser, lastSeenAt: Math.floor(Date.now() / 1000) } as
    | (typeof baseUser & { lastSeenAt: number })
    | null,
  actorRows: [] as [string, number][],
  targets: new Map<number, Viewer | null>(),
  targetLookups: 0,
  touched: [] as string[],
  noted: [] as { user: string; ip: string }[],
  queries: [] as Query[],
};

const tx = drizzle(async (sql, params) => {
  state.queries.push({ sql, params });
  if (sql.startsWith('select "sessions"."last_seen_at"')) {
    const session = state.session;
    if (!session || session.banned) return { rows: [] };
    return {
      rows: [
        [
          session.lastSeenAt,
          session.id,
          session.username,
          session.usernameNorm,
          session.usernameChangeAfter,
          session.email,
          session.passwordHash,
          session.emailVerifiedAt,
          session.isAdmin,
          session.role,
          session.suspended,
          session.seenCountry,
          session.seenRegion,
          session.seenAt,
        ],
      ],
    };
  }
  if (sql.startsWith('select "users"."id"') && sql.includes('from "sessions"')) {
    const session = state.session;
    return { rows: session && !session.banned ? [[...userRow(session), session.lastSeenAt]] : [] };
  }
  if (sql.startsWith('select "sessions"."token"')) return { rows: state.actorRows };
  if (sql.startsWith('update "sessions"')) {
    state.touched.push(sql);
    return { rows: [] };
  }
  if (sql.startsWith('update "users"')) {
    state.touched.push(sql);
    return { rows: [] };
  }
  throw new Error(`Unexpected query: ${sql}`);
});

Object.defineProperty(tx, "transaction", {
  value: async (fn: (connection: unknown) => Promise<unknown>) => fn(tx),
});
const db = tx;

mock.module("../db/client", () => ({ db, transact: async <T>(fn: (tx: unknown) => Promise<T>) => fn(tx) }));
mock.module("../users/repo", () => ({
  findById: async (id: number) => {
    state.targetLookups++;
    return state.targets.get(id) ?? null;
  },
}));
mock.module("../site/roles", () => ({
  isAdmin: (u: Viewer | null) => !!u && !u.banned && u.isAdmin,
  isStaff: (u: Viewer | null) => !!u && !u.banned && (u.isAdmin || u.role === "moderator"),
}));
mock.module("../mail", () => ({ SITE_URL: "https://sonosphere.test" }));
mock.module("../http", () => ({ ipOf: () => "203.0.113.5" }));
mock.module("./ips", () => ({
  noteIp: (u: Viewer, ip: string) => state.noted.push({ user: u.username, ip }),
}));

mock.module("../access/service", () => ({ accessFor: async () => undefined }));
const session = await import("./session");

beforeEach(() => {
  state.session = { ...baseUser, lastSeenAt: Math.floor(Date.now() / 1000) };
  state.actorRows = [];
  state.targets = new Map();
  state.targetLookups = 0;
  state.touched = [];
  state.noted = [];
  state.queries = [];
  session.clearActAsCache();
  session.clearSessionTouchCache();
  session.clearSessionViewerCache();
});

test("cookies are read only when they hold lowercase hex", () => {
  const request = (cookie: string) => new Request("https://sonosphere.test/", { headers: { cookie } });
  expect(session.hexCookie(request("sid=abc123; other=1"), "sid")).toBe("abc123");
  expect(session.tokenOf(request("theme=dark; sid=deadbeef"))).toBe("deadbeef");
  expect(session.hexCookie(request("sid=ABC123"), "sid")).toBe("");
  expect(session.hexCookie(request("sid=abc-123"), "sid")).toBe("");
  expect(session.hexCookie(request("xsid=abc123"), "sid")).toBe("");
  expect(session.hexCookie(request(""), "sid")).toBe("");
});

test("session cookies are HttpOnly, same-site and secure over HTTPS", () => {
  expect(session.HTTPS).toBe(true);
  expect(session.SECURE).toBe("; Secure");
  expect(session.sessionCookie("abc")).toBe(
    `sid=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=${session.SESSION_LIFE}; Secure`
  );
  expect(session.sessionCookie("", 0)).toBe("sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
  expect(session.actAsCookie(9)).toBe("act_as=9; Path=/; HttpOnly; SameSite=Lax; Secure");
  expect(session.clearActAsCookie()).toBe("act_as=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure");
});

test("an empty token never reaches the database", async () => {
  expect(await session.sessionUser("")).toBeNull();
  expect(state.queries).toEqual([]);
});

test("a session lookup hashes the token, joins the user and enforces ban and age in SQL", async () => {
  const user = await session.sessionUser("secret-token");
  expect(user?.username).toBe("member");
  const query = state.queries[0]!;
  expect(query.sql).toContain('"sessions"."token" = $1');
  expect(query.sql).toContain('"users"."banned" = $2');
  expect(query.sql).toContain('"sessions"."created_at" > $3');
  expect(query.params[0]).toBe(new Bun.CryptoHasher("sha256").update("secret-token").digest("hex"));
  expect(query.params[1]).toBe(false);
  expect(state.touched).toEqual([]);
});

test("a repeated session lookup rechecks only the compact viewer columns", async () => {
  expect((await session.sessionUser("secret-token"))?.username).toBe("member");

  state.session = { ...baseUser, username: "renamed", isAdmin: true, role: "moderator", lastSeenAt: 0 };
  const again = await session.sessionUser("secret-token");
  expect(again).toMatchObject({ username: "renamed", isAdmin: true, role: "moderator" });
  expect(state.queries).toHaveLength(2);
  expect(state.queries[0]!.sql).toContain('"users"."about"');
  expect(state.queries[1]!.sql).not.toContain('"users"."about"');
  expect(state.queries[1]!.sql).toContain('"users"."password_hash"');
});

test("a revoked or banned session drops the cached viewer", async () => {
  await session.sessionUser("secret-token");

  state.session = null;
  expect(await session.sessionUser("secret-token")).toBeNull();

  state.session = { ...baseUser, banned: true, lastSeenAt: 0 };
  expect(await session.sessionUser("secret-token")).toBeNull();

  state.session = { ...baseUser, username: "renamed", lastSeenAt: 0 };
  expect((await session.sessionUser("secret-token"))?.username).toBe("renamed");
  expect(state.queries).toHaveLength(4);
});

test("profile invalidation refreshes all sessions belonging to the changed user", async () => {
  await session.sessionUser("first-token");
  await session.sessionUser("second-token");
  state.session = { ...baseUser, theme: "dark", hideRecent: true, lastSeenAt: 0 };
  session.invalidateSessionViewer(baseUser.id);
  expect(await session.sessionUser("first-token")).toMatchObject({ theme: "dark", hideRecent: true });
  expect(await session.sessionUser("second-token")).toMatchObject({ theme: "dark", hideRecent: true });
  expect(state.queries.slice(-2).every((query) => query.sql.includes('"users"."about"'))).toBe(true);
});

test("an old session is touched with the request's address and browser", async () => {
  state.session = { ...baseUser, lastSeenAt: 0 };
  const request = new Request("https://sonosphere.test/", { headers: { "user-agent": "Test browser" } });
  await session.sessionUser("secret-token", request);
  await Bun.sleep(0);

  expect(state.touched).toHaveLength(1);
  expect(state.touched[0]).toStartWith('update "sessions"');
  expect(state.queries.at(-1)!.params).toContain("Test browser");
  expect(state.queries.at(-1)!.params).toContain("203.0.113.5");
});

test("parallel requests touch an old session only once", async () => {
  state.session = { ...baseUser, lastSeenAt: 0 };
  const request = new Request("https://sonosphere.test/", { headers: { "user-agent": "Test browser" } });
  await Promise.all([
    session.sessionUser("secret-token", request),
    session.sessionUser("secret-token", request),
    session.sessionUser("secret-token", request),
  ]);
  await Bun.sleep(0);

  expect(state.touched.filter((sql) => sql.startsWith('update "sessions"'))).toHaveLength(1);
});

test("a missing or expired session yields no user", async () => {
  state.session = null;
  expect(await session.sessionUser("secret-token")).toBeNull();
});

test("actor ids are looked up in one query and keyed by the original tokens", async () => {
  expect(await session.sessionActorIds([])).toEqual(new Map());
  expect(state.queries).toEqual([]);

  const first = new Bun.CryptoHasher("sha256").update("token-one").digest("hex");
  const second = new Bun.CryptoHasher("sha256").update("token-two").digest("hex");
  state.actorRows = [
    [second, 9],
    [first, 7],
  ];
  const ids = await session.sessionActorIds(["token-one", "token-two"]);
  expect(ids).toEqual(
    new Map([
      ["token-one", 7],
      ["token-two", 9],
    ])
  );
  expect(state.queries[0]!.params).toEqual([first, second, false, expect.any(Number)]);
});

test("impersonation needs two different users", () => {
  expect(session.impersonating({ ...baseUser, id: 7 } as Viewer, { ...baseUser, id: 7 } as Viewer)).toBe(false);
  expect(session.impersonating({ ...baseUser, id: 7 } as Viewer, { ...baseUser, id: 1 } as Viewer)).toBe(true);
  expect(session.impersonating(null, { ...baseUser, id: 1 } as Viewer)).toBe(false);
  expect(session.impersonating({ ...baseUser, id: 7 } as Viewer, null)).toBe(false);
});

test("an anonymous request has no viewer", async () => {
  expect(await session.viewerOf(new Request("https://sonosphere.test/"))).toEqual({ user: null, actor: null });
  expect(state.noted).toEqual([]);
});

test("a signed-in request records its address and returns the actor as viewer", async () => {
  const request = new Request("https://sonosphere.test/", { headers: { cookie: "sid=deadbeef" } });
  const viewer = await session.viewerOf(request);
  expect(viewer.user?.username).toBe("member");
  expect(viewer.actor?.username).toBe("member");
  expect(state.noted).toEqual([{ user: "member", ip: "203.0.113.5" }]);
});

test("only an admin may act as someone else, and never as staff or a banned account", async () => {
  const member = { ...baseUser, id: 7 } as Viewer;
  const banned = { ...baseUser, id: 8, banned: true } as Viewer;
  const moderator = { ...baseUser, id: 9, role: "moderator" } as Viewer;
  state.targets.set(7, member);
  state.targets.set(8, banned);
  state.targets.set(9, moderator);

  state.session = { ...baseUser, id: 1, username: "admin", isAdmin: true, role: "admin", lastSeenAt: 0 };
  const as = (id: number) =>
    session.viewerOf(new Request("https://sonosphere.test/", { headers: { cookie: `sid=deadbeef; act_as=${id}` } }));

  expect((await as(7)).user?.id).toBe(7);
  expect((await as(8)).user?.id).toBe(1);
  expect((await as(9)).user?.id).toBe(1);
  expect((await as(1)).user?.id).toBe(1);
  expect((await as(404)).user?.id).toBe(1);

  state.session = { ...baseUser, id: 7, lastSeenAt: 0 };
  expect((await as(7)).user?.id).toBe(7);
  expect((await as(9)).user?.id).toBe(7);
});

test("an impersonation target is loaded once per short window", async () => {
  const member = { ...baseUser, id: 7 } as Viewer;
  state.targets.set(7, member);
  state.session = { ...baseUser, id: 1, username: "admin", isAdmin: true, role: "admin", lastSeenAt: 0 };
  const as = () =>
    session.viewerOf(new Request("https://sonosphere.test/", { headers: { cookie: "sid=deadbeef; act_as=7" } }));

  expect((await as()).user?.id).toBe(7);
  state.targets.set(7, { ...member, username: "renamed" } as Viewer);
  expect((await as()).user?.username).toBe("member");
  expect(state.targetLookups).toBe(1);

  session.clearActAsCache();
  expect((await as()).user?.username).toBe("renamed");
  expect(state.targetLookups).toBe(2);
});

test("a valid visitor country is stored once per day unless unchanged", async () => {
  const request = (country: string, region?: string) =>
    new Request("https://sonosphere.test/", {
      headers: { cookie: "sid=deadbeef", "cf-ipcountry": country, ...(region ? { "cf-region": region } : {}) },
    });
  await session.viewerOf(request("US", "California"));
  await Bun.sleep(0);
  expect(state.touched).toHaveLength(1);
  expect(state.touched[0]).toStartWith('update "users"');
  expect(state.queries.at(-1)!.params).toEqual(["US", "California", expect.any(Number), 7]);

  state.touched = [];
  await session.viewerOf(request("XX"));
  await session.viewerOf(request("USA"));
  await session.viewerOf(request("1A"));
  await Bun.sleep(0);
  expect(state.touched).toEqual([]);

  state.session = {
    ...baseUser,
    lastSeenAt: Math.floor(Date.now() / 1000),
    seenCountry: "US",
    seenRegion: "California",
    seenAt: Math.floor(Date.now() / 1000),
  };
  await session.viewerOf(request("us", "California"));
  await Bun.sleep(0);
  expect(state.touched).toEqual([]);
});
