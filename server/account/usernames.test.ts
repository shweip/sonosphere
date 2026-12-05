import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { usernameHistory, users } from "../db/schema";
import { now } from "../util";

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
  countryCode: "",
  profileLinks: "[]",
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
  seenCountry: null,
  seenRegion: null,
  seenAt: null,
  registeredAt: 1,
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
  unreadNotifications: 0,
};
const userOrder = Object.keys(getTableColumns(users)) as (keyof typeof baseUser)[];
const userRow = (u: typeof baseUser) => userOrder.map((key) => u[key]);
const historyCols = Object.keys(getTableColumns(usernameHistory)) as (keyof typeof baseHistory)[];
const baseHistory = {
  id: 5,
  userId: 7,
  previous: "oldname",
  previousNorm: "oldname",
  next: "member",
  createdAt: now() - 100,
  reservedUntil: now() + 1000,
  releasedAt: null as number | null,
  undoneAt: null as number | null,
  isUndo: false,
};
const historyRow = (h: typeof baseHistory) => historyCols.map((key) => h[key]);

const state = {
  user: { ...baseUser } as typeof baseUser | null,
  latest: { ...baseHistory } as typeof baseHistory | null,
  currentExists: false,
  reserved: false,
  alias: { ...baseUser } as typeof baseUser | null,
  held: [] as { username: string; expiresAt: number }[],
  released: [] as string[],
  updated: { ...baseUser } as typeof baseUser | null,
  admins: [] as string[],
  claims: new Map<string, number>(),
  invites: 0,
  audits: [] as unknown[],
  events: [] as string[],
  queries: [] as Query[],
};

const tx = drizzle(async (sql, params) => {
  state.queries.push({ sql, params });
  if (sql.trim().toUpperCase().startsWith("SELECT PG_ADVISORY_XACT_LOCK")) {
    state.events.push("lock");
    return { rows: [] };
  }
  if (sql.startsWith('select "users"."id"') && sql.includes('from "username_history"'))
    return { rows: state.alias ? [userRow(state.alias)] : [] };
  if (sql.startsWith('select "id", "username"') && sql.includes('from "users"'))
    return { rows: state.user ? [userRow(state.user)] : [] };
  if (sql.startsWith('select "id" from "users"')) return { rows: state.currentExists ? [[9]] : [] };
  if (sql.startsWith('select "id" from "username_history"')) return { rows: state.reserved ? [[5]] : [] };
  if (sql.startsWith('select "id", "user_id", "previous"') && sql.includes("order by"))
    return { rows: state.latest ? [historyRow(state.latest)] : [] };
  if (sql.startsWith('select "previous", "reserved_until"'))
    return { rows: state.held.map((h) => [h.username, h.expiresAt]) };
  if (sql.startsWith('update "username_history"') && sql.includes("returning"))
    return { rows: state.released.map((username) => [username]) };
  if (sql.startsWith('update "username_history"')) return { rows: [] };
  if (sql.startsWith('insert into "username_history"')) return { rows: [] };
  if (sql.startsWith('update "users"') && sql.includes("returning"))
    return { rows: state.updated ? [userRow(state.updated)] : [] };
  if (sql.startsWith('update "users"')) return { rows: [] };
  throw new Error(`Unexpected query: ${sql}`);
});

Object.defineProperty(tx, "transaction", {
  value: async (fn: (connection: unknown) => Promise<unknown>) => fn(tx),
});
const db = tx;

mock.module("../db/client", () => ({
  db,
  transact: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(tx),
}));
mock.module("../http", () => ({
  bad: (key: string) => {
    throw Object.assign(new Error(key), { status: 400, key });
  },
  fail: (status: number, key: string) => {
    throw Object.assign(new Error(key), { status, key });
  },
  missing: (key: string) => {
    throw Object.assign(new Error(key), { status: 404, key });
  },
}));
mock.module("../site/audit", () => ({
  auditTx: async (_tx: unknown, _actor: unknown, entry: unknown) => {
    state.audits.push(entry);
  },
}));
mock.module("../site/roles", () => ({
  configAdmins: async () => {
    state.events.push("admins");
    return state.admins;
  },
  configAdminClaims: async () => {
    state.events.push("claims");
    return state.claims;
  },
}));
mock.module("../invites/repo", () => ({
  inviteCount: async () => {
    state.events.push("invites");
    return state.invites;
  },
}));

const usernames = await import("./usernames");

const actor = { id: 1, username: "admin" };

beforeEach(() => {
  state.user = { ...baseUser };
  state.latest = { ...baseHistory };
  state.currentExists = false;
  state.reserved = false;
  state.alias = { ...baseUser };
  state.held = [];
  state.released = [];
  state.updated = { ...baseUser, username: "newname" };
  state.admins = [];
  state.claims = new Map();
  state.invites = 0;
  state.audits = [];
  state.events = [];
  state.queries = [];
});

test("username availability checks current names and unexpired reservations", async () => {
  expect(await usernames.usernameUnavailable("Taken")).toBe(false);
  expect(state.queries[0]!.params).toEqual(["taken", 1]);

  state.currentExists = true;
  expect(await usernames.usernameUnavailable("taken")).toBe(true);

  state.currentExists = false;
  state.reserved = true;
  expect(await usernames.usernameUnavailable("taken")).toBe(true);
});

test("reserved names can't be taken as usernames", async () => {
  expect(await usernames.usernameUnavailable("Discord")).toBe(true);
  expect(await usernames.usernameUnavailable("Staff")).toBe(true);
  expect(state.queries).toEqual([]);
});

test("availability can ignore the account's own name", async () => {
  await usernames.usernameUnavailable("member", tx as never, 100, 7);
  expect(state.queries[0]!.sql).toContain("<>");
  expect(state.queries[0]!.params).toEqual(["member", 7, 1]);
});

test("an alias resolves to the user holding the reservation", async () => {
  expect((await usernames.aliasUser("oldname"))?.username).toBe("member");
  state.reserved = false;
  state.alias = null;
  expect(await usernames.aliasUser("oldname")).toBeNull();
});

test("username status includes the shortest allowed name and an undo when available", async () => {
  state.invites = 30;
  state.latest = { ...baseHistory, reservedUntil: now() + 1000 };
  const status = await usernames.usernameStatus(state.user!);
  expect(status).toEqual({
    username: "member",
    changeAfter: 0,
    shortest: 2,
    undo: { username: "oldname", expiresAt: state.latest.reservedUntil },
  });
  expect(state.queries).toHaveLength(1);

  state.latest = { ...baseHistory, reservedUntil: now() - 1 };
  expect((await usernames.usernameStatus(state.user!)).undo).toBeNull();
});

test("changing a username records the old reservation and the new name", async () => {
  const updated = await usernames.changeUsername(7, actor, "newname");
  expect(updated.username).toBe("newname");

  expect(state.queries[0]!.sql).toContain("pg_advisory_xact_lock");
  const insert = state.queries.find((query) => query.sql.startsWith('insert into "username_history"'))!;
  expect(insert.params).toContain(7);
  expect(insert.params).toContain("member");
  expect(insert.params).toContain("newname");
  expect(insert.params).toContain(false);
  expect(state.audits).toEqual([
    {
      action: "user.username.change",
      targetType: "user",
      targetId: 7,
      subjectId: 7,
      label: "newname",
      data: { previous: "member", next: "newname" },
      note: "",
    },
  ]);
});

test("renames resolve invites and admin claims before taking the namespace lock", async () => {
  state.admins = ["newname"];
  state.claims = new Map([["newname", 7]]);
  await usernames.changeUsername(7, actor, "newname");
  expect(state.events.indexOf("lock")).toBeGreaterThan(state.events.indexOf("admins"));
  expect(state.events.indexOf("lock")).toBeGreaterThan(state.events.indexOf("claims"));
  expect(state.events.indexOf("lock")).toBeGreaterThan(state.events.indexOf("invites"));
});

test("a username can be changed back once, marking the change undone", async () => {
  state.latest = { ...baseHistory, previous: "oldname", reservedUntil: now() + 1000 };
  state.updated = { ...baseUser, username: "oldname" };
  const updated = await usernames.changeUsername(7, actor, undefined, true);
  expect(updated.username).toBe("oldname");

  const undoUpdate = state.queries.find(
    (query) => query.sql.startsWith('update "username_history"') && query.sql.includes('"undone_at"')
  )!;
  expect(undoUpdate.params).toContain(state.latest.id);
  const insert = state.queries.find((query) => query.sql.startsWith('insert into "username_history"'))!;
  expect(insert.params).toContain(true);
  expect(state.audits[0]).toMatchObject({ action: "user.username.undo", label: "oldname" });
});

test("undo is refused when the previous change is not undoable", async () => {
  state.latest = { ...baseHistory, undoneAt: 1 };
  await expect(usernames.changeUsername(7, actor, undefined, true)).rejects.toMatchObject({
    status: 400,
    key: "usernameChangeNoLongerUndone",
  });
});

test("a change during the cooldown is refused unless an admin overrides it", async () => {
  state.user!.usernameChangeAfter = now() + 100;
  await expect(usernames.changeUsername(7, actor, "newname")).rejects.toMatchObject({
    status: 429,
    key: "changeUsernameOnceEvery7",
  });

  state.updated = { ...baseUser, username: "newname" };
  expect((await usernames.changeUsername(7, actor, "newname", false, true)).username).toBe("newname");
});

test("the same name and unavailable names are refused", async () => {
  await expect(usernames.changeUsername(7, actor, "member")).rejects.toMatchObject({
    status: 400,
    key: "chooseDifferentUsername",
  });

  state.currentExists = true;
  await expect(usernames.changeUsername(7, actor, "newname")).rejects.toMatchObject({
    status: 400,
    key: "usernameTakenTemporarilyReserved",
  });
});

test("a configured admin name cannot be taken from its current holder", async () => {
  state.admins = ["newname"];
  state.claims = new Map([["newname", 9]]);
  await expect(usernames.changeUsername(7, actor, "newname")).rejects.toMatchObject({
    status: 400,
    key: "usernameTakenTemporarilyReserved",
  });
});

test("short usernames depend on invitations", async () => {
  state.invites = 0;
  await expect(usernames.changeUsername(7, actor, "ab")).rejects.toMatchObject({
    status: 400,
    key: "invalidUsername",
  });
  state.invites = 25;
  state.updated = { ...baseUser, username: "ab" };
  expect((await usernames.changeUsername(7, actor, "ab")).username).toBe("ab");
});

test("a missing account cannot change or manage names", async () => {
  state.user = null;
  await expect(usernames.changeUsername(7, actor, "newname")).rejects.toMatchObject({
    status: 404,
    key: "userNotFound",
  });
  await expect(usernames.manageUsernames(7, actor, "release", "")).rejects.toMatchObject({
    status: 404,
    key: "userNotFound",
  });
});

test("held names are listed without release or expiry", async () => {
  state.held = [{ username: "oldname", expiresAt: now() + 100 }];
  expect(await usernames.heldUsernames(7)).toEqual([{ username: "oldname", expiresAt: state.held[0]!.expiresAt }]);
  expect(state.queries[0]!.params[0]).toBe(7);
});

test("releasing held names records them in the audit", async () => {
  state.released = ["oldname", "older"];
  await usernames.manageUsernames(7, actor, "release", "cleanup");
  expect(state.audits).toEqual([
    {
      action: "user.username.release",
      targetType: "user",
      targetId: 7,
      subjectId: 7,
      label: "member",
      note: "cleanup",
      data: { released: ["oldname", "older"] },
    },
  ]);
});

test("clearing a cooldown records the previous deadline", async () => {
  state.user!.usernameChangeAfter = 123;
  await usernames.manageUsernames(7, actor, "cooldown", "support");
  expect(state.queries.some((query) => query.sql.startsWith('update "users"') && query.params[0] === 0)).toBe(true);
  expect(state.audits[0]).toEqual({
    action: "user.username.cooldown",
    targetType: "user",
    targetId: 7,
    subjectId: 7,
    label: "member",
    note: "support",
    data: { previous: 123 },
  });
});
