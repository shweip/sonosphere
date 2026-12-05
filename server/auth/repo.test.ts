import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { users } from "../db/schema";
import type { Tx } from "../db/client";

type Query = { sql: string; params: unknown[] };

const baseUser = {
  id: 7,
  username: "alice",
  usernameFont: "default",
  profileAccent: null,
  profileAccentEnd: null,
  usernameNorm: "alice",
  usernameChangeAfter: 0,
  email: "alice@example.test",
  passwordHash: "hash",
  realname: "",
  pronouns: "",
  about: "",
  country: "",
  profileLinks: "[]",
  badgeOrder: [],
  imageId: null,
  bannerId: null,
  hideRecent: false,
  privateListening: false,
  shoutsEnabled: true,
  showCosmetics: true,
  useProfileTheme: false,
  notifyPopups: true,
  unreadNotifications: 0,
  seenCountry: null,
  seenRegion: null,
  seenAt: null,
  registeredAt: 0,
  isAdmin: false,
  suspended: false,
  role: "user",
  banned: false,
  bannedAt: null,
  banReason: "",
  dmPolicy: "requests",
  dmMuted: false,
  emailVerifiedAt: null,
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
  userId: 42 as number | null,
  login: { ...baseUser } as typeof baseUser | null,
  emailRow: [[1]] as unknown[][] | null,
  openReports: 3,
  unread: 5,
  pendingEmail: "next@example.test" as string | null,
  usernameFree: true,
  linked: [] as { provider: string; subject: string; name: string; userId: number }[],
  queries: [] as Query[],
};

const tx = drizzle(async (sql, params) => {
  state.queries.push({ sql, params });
  if (sql.startsWith('insert into "sessions"')) return { rows: [] };
  if (sql.startsWith('delete from "sessions"')) return { rows: [] };
  if (sql.startsWith('select "id", "username"') && sql.includes('from "users"'))
    return { rows: state.login ? [userRow(state.login)] : [] };
  if (sql.startsWith('select 1 from "users"')) return { rows: state.emailRow ?? [] };
  if (sql.startsWith('insert into "users"'))
    return { rows: state.userId === null ? [] : [userRow({ id: state.userId })] };
  if (sql.includes("inner join (select count(*) filter")) {
    return {
      rows: [
        [
          false,
          "default",
          "#112233",
          null,
          [],
          state.unread,
          4,
          2,
          sql.includes('"reports"') ? state.openReports : 0,
          state.pendingEmail,
        ],
      ],
    };
  }
  if (sql.startsWith('select "unread_notifications" from "users"')) return { rows: [[state.unread]] };
  throw new Error(`Unexpected query: ${sql}`);
});

Object.defineProperty(tx, "transaction", {
  value: async (fn: (connection: unknown) => Promise<unknown>) => fn(tx),
});
const db = tx;

mock.module("../db/client", () => ({
  db,
  transact: async <T>(fn: (connection: Tx) => Promise<T>): Promise<T> => fn(tx as unknown as Tx),
}));
mock.module("../account/usernames", () => ({
  lockUsernameClaims: async () => {},
  usernameUnavailable: async () => !state.usernameFree,
  aliasUser: async () => null,
}));
mock.module("./oauth/repo", () => ({
  addLink: async (link: { provider: string; subject: string; name: string }, userId: number) => {
    state.linked.push({ ...link, userId });
  },
}));

const repo = await import("./repo");

beforeEach(() => {
  state.userId = 42;
  state.login = { ...baseUser };
  state.emailRow = [[1]];
  state.openReports = 3;
  state.unread = 5;
  state.pendingEmail = "next@example.test";
  state.usernameFree = true;
  state.linked = [];
  state.queries = [];
});

test("a session stores the token digest, request details and timestamps", async () => {
  const request = new Request("https://sonosphere.test/login", {
    headers: { "user-agent": "Test browser", "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
  });
  await repo.createSession("secret-token", 7, request);

  const [query] = state.queries;
  expect(query!.sql).toStartWith('insert into "sessions"');
  const digest = new Bun.CryptoHasher("sha256").update("secret-token").digest("hex");
  expect(query!.params).toContain(digest);
  expect(query!.params).toContain(7);
  expect(query!.params).toContain("Test browser");
  expect(query!.params).toContain("203.0.113.9");
});

test("a session without a request keeps empty request details", async () => {
  await repo.createSession("secret-token", 7);
  const [query] = state.queries;
  expect(query!.params).toContain("");
  expect(query!.params).toContain(7);
});

test("deleting a session looks it up by digest", async () => {
  await repo.deleteSession("secret-token");
  const digest = new Bun.CryptoHasher("sha256").update("secret-token").digest("hex");
  expect(state.queries[0]!.sql).toStartWith('delete from "sessions"');
  expect(state.queries[0]!.params).toEqual([digest]);
});

test("login can use either the normalized username or the email", async () => {
  const found = await repo.findByLogin("alice");
  expect(found?.username).toBe("alice");
  expect(state.queries[0]!.sql).toContain('"users"."username_norm"');
  expect(state.queries[0]!.sql).toContain('"users"."email"');
  expect(state.queries[0]!.params).toEqual(["alice", "alice", 1]);
});

test("login returns null when nothing matches", async () => {
  state.login = null;
  expect(await repo.findByLogin("nobody")).toBeNull();
});

test("an email is taken unless it belongs to the excluded account", async () => {
  expect(await repo.emailTaken("alice@example.test")).toBe(true);
  expect(state.queries[0]!.params).toEqual(["alice@example.test", 0, 1]);
  state.emailRow = null;
  expect(await repo.emailTaken("alice@example.test", 7)).toBe(false);
  expect(state.queries[1]!.params).toEqual(["alice@example.test", 7, 1]);
});

test("creating an account locks the namespace, stores the user and links the provider", async () => {
  const user = await repo.createUser("alice", "alice@example.test", "hash", "en", true, {
    provider: "google",
    subject: "g-1",
    name: "Alice",
  });

  expect(user.id).toBe(42);
  expect(user.username).toBe("alice");
  expect(state.linked).toEqual([{ provider: "google", subject: "g-1", name: "Alice", userId: 42 }]);
  const insert = state.queries.find((query) => query.sql.startsWith('insert into "users"'))!;
  expect(insert.params).toContain("alice");
  expect(insert.params).toContain("alice@example.test");
  expect(insert.params).toContain("hash");
  expect(insert.params).toContain("en");
  expect(insert.params).toHaveLength(7);
});

test("a reserved username stops account creation", async () => {
  state.usernameFree = false;
  await expect(repo.createUser("alice", "alice@example.test", "hash", "en")).rejects.toMatchObject({
    status: 400,
    key: "usernameTakenTemporarilyReserved",
  });
  expect(state.queries.some((query) => query.sql.startsWith('insert into "users"'))).toBe(false);
});

test("a missing inserted row is a server error", async () => {
  state.userId = null;
  await expect(repo.createUser("alice", "alice@example.test", "hash", "en")).rejects.toThrow(
    "The new account was not stored"
  );
});

test("me reads appearance, inbox counts and pending email in one statement", async () => {
  expect(await repo.meDetails(7, true)).toEqual({
    showCosmetics: false,
    usernameFont: "default",
    profileAccent: "#112233",
    profileAccentEnd: null,
    cosmetics: [],
    unread: 5,
    dmUnread: 4,
    dmRequests: 2,
    openReports: 3,
    pendingEmail: "next@example.test",
  });
  expect(state.queries).toHaveLength(1);
  const [query] = state.queries;
  expect(query!.sql).toContain('"reports"."status"');
  expect(query!.sql).toContain('"dm_group_members"."unread" >');
  expect(query!.sql).toContain('"email_tokens"."expires_at" >');
  expect(query!.sql).toContain("join user_cosmetics owned");
  expect(query!.params).toContain("change-confirm");
  expect(query!.params).toContain("change-approve");
});

test("me skips the report count for members and preserves a missing pending email", async () => {
  state.pendingEmail = null;
  expect(await repo.meDetails(7, false)).toMatchObject({ openReports: 0, pendingEmail: null });
  expect(state.queries).toHaveLength(1);
  expect(state.queries[0]!.sql).not.toContain('"reports"');
});

test("notification counts can be read on their own", async () => {
  expect(await repo.unreadCount(7)).toBe(5);
  expect(state.queries[0]!.params).toEqual([7]);

  state.unread = 0;
  expect(await repo.unreadCount(7)).toBe(0);
});
