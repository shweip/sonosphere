import { beforeEach, expect, mock, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { users } from "../db/schema";
import type { User } from "../users/repo";
import { digest, now } from "../util";

type Query = { sql: string; params: unknown[] };
type Token = { hash: string; userId: number; kind: string; email: string; createdAt: number; expiresAt: number };
type Mail = { to: string; subject: string; text: string; html: string; token: string; locale?: string };

const baseUser = {
  id: 7,
  username: "member",
  usernameFont: "default",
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
  registeredAt: now(),
  isAdmin: false,
  suspended: false,
  role: "user",
  banned: false,
  bannedAt: null,
  banReason: "",
  dmPolicy: "requests",
  dmMuted: false,
  emailVerifiedAt: null as number | null,
  purgeWarnedAt: null as number | null,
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
  users: new Map<number, typeof baseUser>(),
  tokenByHash: null as Token | null,
  takeRow: null as Token | null,
  emailTaken: false,
  dueUsers: [] as (typeof baseUser)[],
  purgeIds: [] as number[],
  deleteLockedAccounts: async (_ids: number[]) => {},
  transactions: 0,
  mails: [] as { queue: string; mail: Mail }[],
  wakes: 0,
  changes: [] as unknown[],
  sentry: [] as unknown[],
  queries: [] as Query[],
  deletes: [] as string[],
};

const tx = drizzle(async (sql, params) => {
  state.queries.push({ sql, params });
  if (sql.startsWith("select set_config")) return { rows: [] };
  if (sql.includes("pg_notify")) return { rows: [] };
  const user = state.users.get(Number(params[0]));
  if (sql.startsWith('select "id", "username"') && sql.includes('"users"."id" = $1'))
    return { rows: user ? [userRow(user)] : [] };
  if (sql.startsWith('select "id", "username"') && sql.includes('"users"."email" = $1')) {
    const found = [...state.users.values()].find((u) => u.email === params[0]);
    return { rows: found ? [userRow(found)] : [] };
  }
  if (sql.startsWith('select "id", "username"') && sql.includes("order by"))
    return { rows: state.dueUsers.map(userRow) };
  if (sql.startsWith('select "id" from "users"')) return { rows: state.purgeIds.map((id) => [id]) };
  if (sql.startsWith('select "hash", "user_id", "kind", "email"')) {
    const token = state.tokenByHash && state.tokenByHash.hash === params[0] ? state.tokenByHash : null;
    return {
      rows: token ? [[token.hash, token.userId, token.kind, token.email, token.createdAt, token.expiresAt]] : [],
    };
  }
  if (sql.startsWith('delete from "email_tokens"') && sql.includes("returning")) {
    const token = state.takeRow && state.takeRow.hash === params[0] ? state.takeRow : null;
    return {
      rows: token ? [[token.hash, token.userId, token.kind, token.email, token.createdAt, token.expiresAt]] : [],
    };
  }
  if (sql.startsWith('delete from "email_tokens"')) {
    state.deletes.push(sql);
    return { rows: [] };
  }
  if (sql.startsWith('insert into "email_tokens"')) return { rows: [] };
  if (sql.startsWith('update "users"')) {
    if (sql.includes('"email" = $1') && sql.includes('"email_verified_at" = $2')) {
      const id = Number(params[2]);
      const target = state.users.get(id);
      if (target) {
        target.email = String(params[0]);
        target.emailVerifiedAt = Number(params[1]);
      }
    } else if (sql.includes('"email_verified_at" = $1')) {
      const target = state.users.get(Number(params[1]));
      if (target) target.emailVerifiedAt = Number(params[0]);
    } else if (sql.includes('"password_hash" = $1')) {
      const target = state.users.get(Number(params[2]));
      if (target) {
        target.passwordHash = String(params[0]);
        target.emailVerifiedAt = params[1] === null ? target.emailVerifiedAt : Number(params[1]);
      }
    } else if (sql.includes('"purge_warned_at" = $1')) {
      for (const table of state.users.values()) table.purgeWarnedAt = Number(params[0]);
    }
    return { rows: [] };
  }
  if (sql.startsWith('delete from "sessions"') || sql.startsWith('delete from "api_sessions"')) {
    state.deletes.push(sql);
    return { rows: [] };
  }
  if (sql.startsWith('delete from "api_tokens"') || sql.startsWith('delete from "oauth_accounts"')) {
    state.deletes.push(sql);
    return { rows: [] };
  }
  throw new Error(`Unexpected query: ${sql}`);
});

Object.defineProperty(tx, "transaction", {
  value: async (fn: (connection: unknown) => Promise<unknown>) => {
    state.transactions++;
    return fn(tx);
  },
});
const db = tx;

const mailOf = (subject: string) => (locale: string, to: string, _username: string, token: string) => ({
  to,
  subject,
  text: token,
  html: "",
  token,
  locale,
});

mock.module("@sentry/bun", () => ({ captureException: (error: unknown) => state.sentry.push(error) }));
mock.module("../db/client", () => ({ db, transact: async <T>(fn: (tx: unknown) => Promise<T>) => fn(tx) }));
mock.module("../account/history", () => ({
  recordChange: async (...args: unknown[]) => {
    state.changes.push(args);
  },
}));
mock.module("../account/repo", () => ({
  deleteLockedAccountsTx: (connection: unknown, ids: number[]) => {
    expect(connection).toBe(tx);
    return state.deleteLockedAccounts(ids);
  },
}));
mock.module("../http", () => ({
  fail: (status: number, key: string) => {
    throw Object.assign(new Error(key), { status, key });
  },
  bad: (key: string) => {
    throw Object.assign(new Error(key), { status: 400, key });
  },
}));
mock.module("../i18n", () => ({ userLocale: (u: { locale: string }) => u.locale }));
mock.module("../mail", () => ({
  enqueue: async (_tx: unknown, mail: Mail) => {
    state.mails.push({ queue: "enqueue", mail });
  },
  enqueueMany: async (_tx: unknown, mails: Mail[]) => {
    for (const mail of mails) state.mails.push({ queue: "enqueueMany", mail });
  },
  send: async (mail: Mail) => {
    state.mails.push({ queue: "send", mail });
  },
  wakeDelivery: () => {
    state.wakes++;
  },
}));
mock.module("../mail/templates", () => ({
  verifyMail: mailOf("verify"),
  purgeWarningMail: (locale: string, to: string, username: string, _days: number, token: string) =>
    mailOf("warning")(locale, to, username, token),
  welcomeMail: (locale: string, to: string, username: string) => ({
    to,
    subject: "welcome",
    text: username,
    html: "",
    token: "",
    locale,
  }),
  resetMail: mailOf("reset"),
  changeMail: mailOf("change-confirm"),
  approveEmailChangeMail: (locale: string, to: string, username: string, next: string, token: string) =>
    mailOf("change-approve")(locale, to, username, token),
  emailChangedMail: (locale: string, to: string, username: string, next: string) => ({
    to,
    subject: "changed",
    text: next,
    html: "",
    token: "",
    locale,
    username,
  }),
  passwordChangedMail: mailOf("password-changed"),
  passwordSetMail: mailOf("password-set"),
}));
mock.module("../users/repo", () => ({ findById: async (id: number) => state.users.get(id) ?? null }));
mock.module("./repo", () => ({ emailTaken: async () => state.emailTaken }));

const email = await import("./email");

const RAW = "a".repeat(64);
const tokenOf = (kind: string, overrides: Partial<Token> = {}): Token => ({
  hash: digest(RAW),
  userId: 7,
  kind,
  email: "member@example.test",
  createdAt: now(),
  expiresAt: now() + 3600,
  ...overrides,
});

beforeEach(() => {
  state.users = new Map([[7, { ...baseUser }]]);
  state.tokenByHash = null;
  state.takeRow = null;
  state.emailTaken = false;
  state.dueUsers = [];
  state.purgeIds = [];
  state.deleteLockedAccounts = async () => {};
  state.transactions = 0;
  state.mails = [];
  state.wakes = 0;
  state.changes = [];
  state.sentry = [];
  state.queries = [];
  state.deletes = [];
});

test("an unverified account gets a fresh verification token delivered", async () => {
  state.users.get(7)!.locale = "fr";
  await email.sendVerification(state.users.get(7) as unknown as User, "en");

  expect(state.mails).toHaveLength(1);
  const mail = state.mails[0]!;
  expect(mail.queue).toBe("send");
  expect(mail.mail.subject).toBe("verify");
  expect(mail.mail.to).toBe("member@example.test");
  expect(mail.mail.text).toMatch(/^[a-f0-9]{64}$/);
  expect(mail.mail.locale).toBe("fr");

  const insert = state.queries.find((query) => query.sql.startsWith('insert into "email_tokens"'))!;
  expect(insert.params).toContain(digest(mail.mail.text));
  expect(insert.params).toContain("verify");
  expect(insert.params).toContain(7);
});

test("a verified account is not sent another verification link", async () => {
  state.users.get(7)!.emailVerifiedAt = 123;
  await email.sendVerification(state.users.get(7) as unknown as User, "en");
  expect(state.queries).toEqual([]);
  expect(state.mails).toEqual([]);
});

test("confirming a malformed or unknown token reports an expired link", async () => {
  for (const token of [undefined, "", "abc", "A".repeat(64), `${"a".repeat(64)}0`]) {
    await expect(email.confirmEmail(token)).rejects.toMatchObject({ status: 400, key: "linkExpiredWasAlreadyUsed" });
  }
  await expect(email.confirmEmail("a".repeat(64))).rejects.toMatchObject({
    status: 400,
    key: "linkExpiredWasAlreadyUsed",
  });
});

test("confirming a verification token marks the address verified and welcomes the user", async () => {
  state.users.get(7)!.emailVerifiedAt = null;
  const token = tokenOf("verify");
  state.tokenByHash = token;
  state.takeRow = token;

  const result = await email.confirmEmail(RAW);
  expect(result.approvalPending).toBe(false);
  expect(state.users.get(7)!.emailVerifiedAt).not.toBeNull();
  expect(state.mails.map((entry) => entry.mail.subject)).toEqual(["welcome"]);
  expect(state.queries.some((query) => query.sql.startsWith('update "users"'))).toBe(true);
});

test("a verification token for a different address is refused", async () => {
  const token = tokenOf("verify", { email: "other@example.test" });
  state.tokenByHash = token;
  state.takeRow = token;
  await expect(email.confirmEmail(RAW)).rejects.toMatchObject({
    status: 400,
    key: "linkAddressAccountNoLonger",
  });
});

test("approving a new address queues a confirmation to it and clears one-time cookies", async () => {
  const token = tokenOf("change-approve", { email: "next@example.test" });
  state.tokenByHash = token;
  state.takeRow = token;

  const result = await email.confirmEmail(RAW);
  expect(result.approvalPending).toBe(true);
  expect(state.wakes).toBe(1);
  expect(state.mails).toHaveLength(1);
  expect(state.mails[0]!.mail.subject).toBe("change-confirm");
  expect(state.mails[0]!.mail.to).toBe("next@example.test");

  const insert = state.queries.filter((query) => query.sql.startsWith('insert into "email_tokens"')).at(-1)!;
  expect(insert.params).toContain("change-confirm");
  expect(insert.params).toContain("next@example.test");
});

test("confirming the new address changes the email and revokes every other credential", async () => {
  state.users.get(7)!.emailVerifiedAt = 1;
  const token = tokenOf("change-confirm", { email: "next@example.test" });
  state.tokenByHash = token;
  state.takeRow = token;

  const result = await email.confirmEmail(RAW);
  expect(result.approvalPending).toBe(false);
  expect(state.users.get(7)!.email).toBe("next@example.test");
  expect(state.changes).toHaveLength(1);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "sessions"'))).toBe(true);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "api_sessions"'))).toBe(true);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "api_tokens"'))).toBe(true);
  expect(state.mails[0]!.mail.subject).toBe("changed");
  expect(state.mails[0]!.mail.to).toBe("member@example.test");
});

test("changing to an address another account owns is refused", async () => {
  state.emailTaken = true;
  const token = tokenOf("change-confirm", { email: "taken@example.test" });
  state.tokenByHash = token;
  state.takeRow = token;
  await expect(email.confirmEmail(RAW)).rejects.toMatchObject({
    status: 400,
    key: "emailAlreadyUseByAnother",
  });
});

test("password resets are silent for unknown or banned accounts", async () => {
  await email.requestReset("nobody@example.test");
  expect(state.mails).toEqual([]);

  state.users.get(7)!.banned = true;
  await email.requestReset("member@example.test");
  expect(state.mails).toEqual([]);
});

test("a known address gets a reset link", async () => {
  await email.requestReset("member@example.test");
  expect(state.mails).toHaveLength(1);
  expect(state.mails[0]!.mail.subject).toBe("reset");
  expect(state.mails[0]!.mail.to).toBe("member@example.test");

  const insert = state.queries.find((query) => query.sql.startsWith('insert into "email_tokens"'))!;
  expect(insert.params).toContain("reset");
});

test("a malformed reset token is refused before any change", async () => {
  await expect(email.resetPassword("bad", "new-hash")).rejects.toMatchObject({
    status: 410,
    key: "resetLinkExpiredWasAlready",
  });
  await expect(email.resetPassword("a".repeat(64), "new-hash")).rejects.toMatchObject({
    status: 410,
    key: "resetLinkExpiredWasAlready",
  });
  expect(state.users.get(7)!.passwordHash).toBe("hash");
});

test("a reset is refused for a banned account or an address that changed", async () => {
  const token = tokenOf("reset");
  state.tokenByHash = token;
  state.takeRow = token;
  state.users.get(7)!.banned = true;
  await expect(email.resetPassword(RAW, "new-hash")).rejects.toMatchObject({
    status: 410,
    key: "resetLinkExpiredWasAlready",
  });

  state.users.get(7)!.banned = false;
  state.users.get(7)!.email = "changed@example.test";
  await expect(email.resetPassword(RAW, "new-hash")).rejects.toMatchObject({
    status: 410,
    key: "resetLinkExpiredWasAlready",
  });
});

test("a verified account that resets its password keeps its linked providers", async () => {
  state.users.get(7)!.emailVerifiedAt = 100;
  const token = tokenOf("reset");
  state.tokenByHash = token;
  state.takeRow = token;

  const result = await email.resetPassword(RAW, "new-hash");
  expect(result?.id).toBe(7);
  expect(state.users.get(7)!.passwordHash).toBe("new-hash");
  expect(state.mails.map((entry) => entry.mail.subject)).toEqual(["password-changed"]);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "oauth_accounts"'))).toBe(false);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "sessions"'))).toBe(true);
});

test("an unverified account loses its linked providers when a password is set", async () => {
  state.users.get(7)!.passwordHash = "";
  const token = tokenOf("reset");
  state.tokenByHash = token;
  state.takeRow = token;

  await email.resetPassword(RAW, "new-hash");
  expect(state.users.get(7)!.emailVerifiedAt).not.toBeNull();
  expect(state.mails.map((entry) => entry.mail.subject)).toEqual(["password-set"]);
  expect(state.deletes.some((sql) => sql.startsWith('delete from "oauth_accounts"'))).toBe(true);
});

test("expired email tokens are swept", async () => {
  await email.dropExpiredEmailTokens();
  expect(state.queries[0]!.sql).toStartWith('delete from "email_tokens"');
  expect(state.queries[0]!.sql).toContain('"expires_at" <');
});

test("unverified warnings queue tokens and update the warning time", async () => {
  state.dueUsers = [{ ...baseUser, registeredAt: now() - 13 * 86400 }];
  await email.warnUnverified();

  expect(state.wakes).toBe(1);
  expect(state.mails).toHaveLength(1);
  expect(state.mails[0]!.queue).toBe("enqueueMany");
  expect(state.mails[0]!.mail.subject).toBe("warning");
  const insert = state.queries.find((query) => query.sql.startsWith('insert into "email_tokens"'))!;
  expect(insert.params).toContain("verify");
  expect(state.queries.some((query) => query.sql.includes('"purge_warned_at"'))).toBe(true);
});

test("unverified warnings do nothing when nobody is due", async () => {
  await email.warnUnverified();
  expect(state.mails).toEqual([]);
  expect(state.wakes).toBe(0);
});

test("the purge locks eligible accounts and deletes them together in one transaction", async () => {
  state.purgeIds = [7, 8];
  const batches: number[][] = [];
  state.deleteLockedAccounts = async (ids) => {
    expect(state.transactions).toBe(1);
    expect(state.queries[1]!.sql).toEndWith("for update skip locked");
    batches.push(ids);
  };
  await email.purgeUnverified();

  expect(state.transactions).toBe(1);
  expect(batches).toEqual([[7, 8]]);
  const [timeout, select] = state.queries;
  expect(timeout!.sql).toContain("set_config('transaction_timeout'");
  expect(timeout!.params).toEqual(["15000ms"]);
  expect(select!.sql).toContain('"users"."email_verified_at" is null');
  expect(select!.sql).toContain("access_user_permissions");
  expect(select!.sql).toContain('"users"."email" not like');
  expect(select!.sql).toContain('"users"."registered_at" <');
  expect(select!.sql).toContain('"users"."purge_warned_at" >=');
  expect(select!.sql).toContain('"users"."purge_warned_at" <=');
  expect(select!.sql).toContain('order by "users"."registered_at" asc, "users"."id" asc limit');
  expect(select!.params.at(-1)).toBe(10);
  expect(state.sentry).toEqual([]);
});

test("a purge failure is reported once for the whole batch", async () => {
  const failure = new Error("locked");
  state.purgeIds = [7, 8];
  state.deleteLockedAccounts = async () => {
    throw failure;
  };
  await email.purgeUnverified();

  expect(state.transactions).toBe(1);
  expect(state.sentry).toEqual([failure]);
});

test("the purge stops when no account is due", async () => {
  const remove = mock(async (_ids: number[]) => {});
  state.deleteLockedAccounts = remove;
  await email.purgeUnverified();
  expect(remove).not.toHaveBeenCalled();
  expect(state.sentry).toEqual([]);
});
