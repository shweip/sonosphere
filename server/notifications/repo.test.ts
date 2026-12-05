import { expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";

const state = {
  queries: [] as string[],
  params: [] as unknown[][],
  mail: undefined as Promise<void> | undefined,
  enrichment: undefined as Promise<void> | undefined,
};

const db = drizzle(async (sql, params) => {
  state.queries.push(sql);
  state.params.push(params);
  if (sql.startsWith('insert into "notifications"')) return { rows: [[1, 7, "follow", 8, null, "{}", false, 100]] };
  if (sql.startsWith('update "notifications"')) return { rows: [] };
  if (sql.startsWith("select count(*)")) return { rows: [{ count: 3 }] };
  if (sql.startsWith("select ")) {
    await state.enrichment;
    return { rows: [] };
  }
  throw new Error(`Unexpected query: ${sql}`);
});

mock.module("../db/client", () => ({ db }));
mock.module("../realtime", () => ({ push: () => {} }));
mock.module("./email", () => ({ mailNotice: () => (state.mail ??= new Promise(() => {})) }));
mock.module("../auth/repo", () => ({ unreadCount: async () => 0 }));

const { latestFor, markAllRead, shape, notify } = await import("./repo");

const row = {
  id: 1,
  type: "follow",
  data: '{"body":"hello"}',
  read: false,
  createdAt: 100,
  actorId: 7,
  username: "alice",
  image: null,
  owner: null,
  showCosmetics: true,
  usernameFont: "default",
  profileAccent: null,
  profileAccentEnd: null,
};

test("shape parses data once and merges the owner", () => {
  expect(shape({ ...row, owner: "bob" }).data).toEqual({ body: "hello", owner: "bob" });
});

test("shape tolerates malformed data", () => {
  expect(shape({ ...row, data: "not json" }).data).toEqual({});
  expect(shape({ ...row, data: "null", owner: "bob" }).data).toEqual({ owner: "bob" });
});

test.each([
  ["unread", '"notifications"."read" =', false],
  ["messages", '"notifications"."type" =', "message"],
  ["activity", '"notifications"."type" <>', "message"],
] as const)("%s filters rows before pagination and filters the empty-page count", async (filter, condition, value) => {
  const start = state.queries.length;
  expect(await latestFor(7, 2, 4, filter)).toEqual({ items: [], total: 3 });
  const [list, count] = state.queries.slice(start);
  expect(list).toContain(`where ("notifications"."user_id" = $1 and ${condition} $2) order by`);
  expect(list).toContain("limit $3 offset $4");
  expect(count).toContain(`where ("notifications"."user_id" = $1 and ${condition} $2)`);
  expect(state.params.slice(start)).toEqual([
    [7, value, 2, 4],
    [7, value],
  ]);
});

test.each([
  ["messages", '"notifications"."type" ='],
  ["activity", '"notifications"."type" <>'],
] as const)("mark all read respects the %s scope and owner", async (filter, condition) => {
  await markAllRead(7, filter);
  expect(state.queries.at(-1)).toContain(
    `where ("notifications"."user_id" = $2 and "notifications"."read" = $3 and ${condition} $4)`
  );
  expect(state.params.at(-1)).toEqual([true, 7, false, "message"]);
});

test("notify persists the notification without waiting for enrichment or mail", async () => {
  state.mail = new Promise(() => {});
  state.enrichment = new Promise(() => {});
  const result = await Promise.race([
    notify(7, "follow", 8, {}, true).then(() => "sent"),
    Bun.sleep(100).then(() => "waited"),
  ]);
  expect(result).toBe("sent");
  expect(state.queries.some((sql) => sql.startsWith('insert into "notifications"'))).toBe(true);
});

test("message notices start read so a message only counts on the messages badge", async () => {
  const readOf = async (type: string) => {
    state.queries.length = 0;
    state.params.length = 0;
    await notify(7, type, 8, {}, true);
    const insert = state.queries.findIndex((sql) => sql.startsWith('insert into "notifications"'));
    return state.params[insert]!.find((value) => typeof value === "boolean");
  };
  expect(await readOf("message")).toBe(true);
  expect(await readOf("follow")).toBe(false);
});
