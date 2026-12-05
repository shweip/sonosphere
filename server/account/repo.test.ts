import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { users } from "../db/schema";
import type { User } from "../users/repo";
import { digest } from "../util";

type Query = { sql: string; params: unknown[] };
const baseUser = {
  id: 7,
  username: "member",
  usernameFont: "default",
  profileAccent: null,
  profileAccentEnd: null,
  usernameNorm: "member",
  usernameChangeAfter: 0,
  email: "member@example.test",
  passwordHash: "old-hash",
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
};
const userOrder = Object.keys(getTableColumns(users)) as (keyof typeof baseUser)[];
const userRow = (u: typeof baseUser) => userOrder.map((key) => u[key]);

const state = {
  user: { ...baseUser } as typeof baseUser | null,
  updated: { ...baseUser } as typeof baseUser | null,
  deletable: true,
  handedOff: [] as number[][],
  queries: [] as Query[],
  deletes: [] as string[],
};

const tx = drizzle(async (sql, params) => {
  state.queries.push({ sql, params });
  if (sql.includes("pg_notify")) return { rows: [] };
  if (sql.startsWith("select set_config")) return { rows: [] };
  if (sql.startsWith('select "id", "username"') && sql.includes('from "users"'))
    return { rows: state.user ? [userRow(state.user)] : [] };
  if (sql.startsWith('update "users"') && sql.includes("returning"))
    return { rows: state.updated ? [userRow(state.updated)] : [] };
  if (sql.startsWith('update "users"')) return { rows: [] };
  if (sql.startsWith('select "id" from "users"')) return { rows: state.deletable ? [[7]] : [] };
  if (sql.startsWith("delete ")) {
    state.deletes.push(sql);
    return { rows: [] };
  }
  throw new Error(`Unexpected query: ${sql}`);
});

Object.defineProperty(tx, "transaction", {
  value: async (fn: (connection: unknown) => Promise<unknown>) => fn(tx),
});
const db = tx;

mock.module("../db/client", () => ({ db, transact: async <T>(fn: (tx: unknown) => Promise<T>) => fn(tx) }));
mock.module("../http", () => ({
  bad: (key: string) => {
    throw Object.assign(new Error(key), { status: 400, key });
  },
  missing: (key: string) => {
    throw Object.assign(new Error(key), { status: 404, key });
  },
}));
mock.module("../dm/groups.repo", () => ({
  handOffGroupsForUsersTx: async (_tx: unknown, userIds: number[]) => {
    state.handedOff.push(userIds);
    expect(state.deletes.some((sql) => sql.startsWith('delete from "users"'))).toBe(false);
  },
}));

const repo = await import("./repo");

beforeEach(() => {
  state.user = { ...baseUser };
  state.updated = { ...baseUser };
  state.deletable = true;
  state.handedOff = [];
  state.queries = [];
  state.deletes = [];
});

test("locking a profile returns it or reports a missing user", async () => {
  const user = await repo.lockProfile(tx as never, 7);
  expect(user.username).toBe("member");
  expect(state.queries[0]!.sql).toContain("for update");

  state.user = null;
  await expect(repo.lockProfile(tx as never, 7)).rejects.toMatchObject({ status: 404, key: "userNotFound" });
});

test("updating with no defined fields changes nothing", async () => {
  const current = { ...baseUser } as unknown as User;
  expect(await repo.updateProfile(tx as never, current, { about: undefined, realname: undefined })).toBe(current);
  expect(state.queries).toEqual([]);
});

test("updating a profile returns the stored row", async () => {
  state.updated = { ...baseUser, about: "new" };
  const updated = await repo.updateProfile(tx as never, { ...baseUser, id: 7 } as unknown as User, { about: "new" });
  expect(updated.about).toBe("new");
  const query = state.queries[0]!;
  expect(query.sql).toStartWith('update "users" set "about" = $1');
  expect(query.params).toEqual(["new", 7]);
});

test("changing a country stores its canonical code", async () => {
  state.updated = { ...baseUser, country: "United States", countryCode: "US" };
  await repo.updateProfile(tx as never, { ...baseUser, id: 7 } as unknown as User, { country: "United States" });

  const query = state.queries[0]!;
  expect(query.sql).toContain('"country_code"');
  expect(query.params).toEqual(["United States", "US", 7]);
});

test("a profile update that no longer matches a row reports it missing", async () => {
  state.updated = null;
  await expect(
    repo.updateProfile(tx as never, { ...baseUser, id: 7 } as unknown as User, { about: "new" })
  ).rejects.toMatchObject({ status: 404, key: "userNotFound" });
});

test("changing a password requires the expected hash and revokes other credentials", async () => {
  await repo.setPasswordHash(7, "new-hash", "old-hash", "keep-token");

  const update = state.queries.find((query) => query.sql.startsWith('update "users"'))!;
  expect(update.params).toEqual(["new-hash", 7]);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "email_tokens"'))).toBe(true);
  const sessions = state.queries.find((query) => query.sql.startsWith('delete from "sessions"'))!;
  expect(sessions.params).toEqual([7, digest("keep-token")]);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "api_sessions"'))).toBe(true);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "api_tokens"'))).toBe(true);
});

test("a changed password rejects a stale expected hash", async () => {
  await expect(repo.setPasswordHash(7, "new-hash", "other-hash", "keep")).rejects.toMatchObject({
    status: 400,
    key: "credentialsChangedRefreshTryAgain",
  });
  state.user = null;
  await expect(repo.setPasswordHash(7, "new-hash", "old-hash", "keep")).rejects.toMatchObject({
    status: 400,
    key: "credentialsChangedRefreshTryAgain",
  });
});

test("deleting an account removes its shouts, notes and the account after handing off groups", async () => {
  expect(await repo.deleteAccount(7)).toBe(true);
  expect(state.queries[0]!.sql).toContain("for update");
  expect(state.handedOff).toEqual([[7]]);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "shouts"') && sql.includes('"target_type"'))).toBe(
    true
  );
  expect(state.deletes.some((sql) => sql.startsWith('delete from "mod_notes"'))).toBe(true);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "users"'))).toBe(true);
});

test("deleting a missing account leaves everything alone", async () => {
  state.deletable = false;
  expect(await repo.deleteAccount(7)).toBe(false);
  expect(state.handedOff).toEqual([]);
  expect(state.deletes).toEqual([]);
});

test("deleting locked accounts batches each cleanup before deleting users", async () => {
  await repo.deleteLockedAccountsTx(tx as never, [7, 8]);

  const [journalShouts, profileShouts, notes, users, firstNotify, secondNotify] = state.queries;
  expect(state.queries).toHaveLength(6);
  expect(journalShouts!.sql).toContain('from "journals"');
  expect(journalShouts!.params).toEqual(["journal", 7, 8]);
  expect(profileShouts!.sql).toStartWith('delete from "shouts"');
  expect(profileShouts!.params).toEqual(["user", 7, 8]);
  expect(notes!.sql).toStartWith('delete from "mod_notes"');
  expect(notes!.params).toEqual([7, 8]);
  expect(state.handedOff).toEqual([[7, 8]]);
  expect(users!.sql).toStartWith('delete from "users"');
  expect(users!.params).toEqual([7, 8]);
  expect(firstNotify!.sql).toContain("pg_notify");
  expect(firstNotify!.params).toEqual(["discord_watched", "7"]);
  expect(secondNotify!.params).toEqual(["discord_watched", "8"]);
});
