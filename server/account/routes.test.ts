import { beforeEach, expect, mock, test } from "bun:test";
import type { Viewer } from "../http";

const member = {
  id: 7,
  username: "member",
  email: "member@example.test",
  realname: "Member",
  pronouns: "",
  about: "",
  country: "GB",
  profileLinks: "[]",
  imageId: null,
  bannerId: null,
  hideRecent: false,
  privateListening: false,
  shoutsEnabled: true,
  notifyPopups: true,
  registeredAt: 1,
  isAdmin: false,
  role: "user",
  suspended: false,
  banned: false,
  dmPolicy: "requests",
  emailNotify: "instant",
  emailMuted: "",
  theme: "system",
  locale: "",
  playbackOrder: "youtube,music,spotify",
  useProfileTheme: false,
  emailVerifiedAt: 1 as number | null,
  passwordHash: "hash",
  usernameNorm: "member",
  usernameChangeAfter: 0,
  profileAccent: null as string | null,
  profileAccentEnd: null as string | null,
  usernameFont: "default",
} as Viewer;
const admin = { ...member, id: 1, username: "admin", isAdmin: true, role: "admin" } as Viewer;

let refuseBanned: () => never = () => {
  throw new Error("bannedFromService");
};

const state = {
  user: member as Viewer | null,
  actor: member as Viewer | null,
  token: "",
  meUser: { username: "member" } as unknown,
  status: { username: "member", changeAfter: 0, shortest: 3, undo: null } as unknown,
  lockedUser: member as Viewer | null,
  updatedUser: member as Viewer | null,
  passwordOk: true,
  currentPasswordOk: true,
  emailTaken: false,
  bannedEmail: false,
  wait: 0,
  rateResults: [] as number[],
  calls: [] as string[],
  updates: [] as { user: Viewer; fields: Record<string, unknown> }[],
  audits: [] as unknown[],
  changes: [] as unknown[],
  emailChanges: [] as { user: Viewer; email: string }[],
  setPasswords: [] as unknown[],
  deleted: [] as number[],
  ended: [] as string[],
  woken: 0,
  listened: [] as string[],
  profiles: [] as number[],
  clears: [] as unknown[],
  cleanup: [] as { userId: number; kind: string; range?: unknown }[],
  cleanupDeletes: [] as { userId: number; kind: string; range?: unknown }[],
  cleanupPreview: { count: 0, examples: [] } as { count: number; examples: unknown[] },
  exportBatches: [] as Record<string, unknown>[][],
  exported: [] as string[],
};

mock.module("../auth/session", () => ({
  viewerOf: async () => ({ user: state.user, actor: state.actor }),
  impersonating: (user: Viewer | null, actor: Viewer | null) => !!user && !!actor && user.id !== actor.id,
  tokenOf: () => state.token,
  clearActAsCookie: () => "act_as=; Max-Age=0",
  invalidateSessionViewer: () => {},
}));
mock.module("../site/roles", () => ({
  isStaff: (u: Viewer | null) => !!u && !u.banned && (u.isAdmin || u.role === "moderator"),
  isAdmin: (u: Viewer | null) => !!u && !u.banned && u.isAdmin,
}));
mock.module("../site/audit", () => ({
  audit: async (...args: unknown[]) => {
    state.audits.push(args);
  },
  auditTx: async (...args: unknown[]) => {
    state.audits.push(args);
  },
}));
mock.module("../kv", () => ({
  attempt: async () => true,
  hits: async () => state.wait,
  hitWindows: async () => 0,
  rateWindows: async (windows: { key: string }[]) => {
    state.calls.push(`rate:${windows.map((window) => window.key).join(",")}`);
    return windows.map(() => state.rateResults.shift() ?? 0);
  },
}));
mock.module("../auth/email", () => ({
  passwordChanged: async (u: Viewer) => {
    state.calls.push(`password-changed:${u.id}`);
  },
  startEmailChangeTx: async (_tx: unknown, u: Viewer, email: string) => {
    state.emailChanges.push({ user: u, email });
  },
}));
mock.module("../auth/ips", () => ({
  refuseBannedEmail: async (email: string) => {
    if (state.bannedEmail) refuseBanned();
    state.calls.push(`refuse:${email}`);
  },
}));
mock.module("../auth/repo", () => ({
  emailTaken: async (email: string, except?: number) => {
    state.calls.push(`email-taken:${email}:${except}`);
    return state.emailTaken;
  },
}));
mock.module("../auth/service", () => ({
  confirmedBy: async (_u: Viewer, password: string) => state.passwordOk && password === "correct",
  endSession: async (headers: Headers, token = "") => {
    state.ended.push(token);
    headers.append("Set-Cookie", "sid=; Max-Age=0");
  },
  hashPassword: async (password: string) => {
    state.calls.push(`hash:${password}`);
    return "hashed";
  },
  me: async (user: Viewer, actor?: Viewer | null) => {
    state.calls.push(`me:${user.id}:${actor?.id ?? "none"}`);
    return state.meUser;
  },
  MIN_PASSWORD: 8,
  passwordMatches: async (_u: Viewer, password: string) => state.currentPasswordOk && password === "current",
  validEmail: (email: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email),
}));
mock.module("../dm/service", () => ({ POLICIES: ["everyone", "requests", "following", "nobody"] }));
mock.module("../db/client", () => ({
  db: {},
  transact: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn({}),
}));
mock.module("./history", () => ({
  recordChange: async (...args: unknown[]) => {
    state.changes.push(args);
  },
}));
mock.module("./usernames", () => ({
  changeUsername: async (userId: number, actor: Viewer, requested: unknown, undo = false) => {
    state.calls.push(`change:${userId}:${actor.id}:${String(requested)}:${undo}`);
    return state.updatedUser;
  },
  usernameStatus: async (user: Viewer) => {
    state.calls.push(`status:${user.id}`);
    return state.status;
  },
}));
mock.module("../realtime", () => ({
  listeningChanged: (userId: number, change: string) => state.listened.push(`${userId}:${change}`),
  listeningProfileChanged: (userId: number) => state.profiles.push(userId),
}));
mock.module("../listening/repo", () => ({
  deleteAllScrobbles: async (userId: number, audit?: (tx: unknown, deleted: number) => Promise<void>) => {
    state.clears.push({ userId, audit: !!audit });
    if (audit) await audit({}, 12);
    return 12;
  },
  cleanupPreview: async (userId: number, kind: string, range?: unknown) => {
    state.cleanup.push({ userId, kind, range });
    return state.cleanupPreview;
  },
  deleteCleanupScrobbles: async (userId: number, kind: string, range?: unknown) => {
    state.cleanupDeletes.push({ userId, kind, range });
    return 5;
  },
  exportLoved: async function* () {
    state.exported.push("loved");
    for (const batch of state.exportBatches) yield batch;
  },
  exportScrobbles: async function* () {
    state.exported.push("scrobbles");
    for (const batch of state.exportBatches) yield batch;
  },
}));
mock.module("../mail", () => ({
  wakeDelivery: () => {
    state.woken++;
  },
}));
mock.module("./repo", () => ({
  lockProfile: async () => {
    state.calls.push("lock");
    return state.lockedUser;
  },
  updateProfile: async (_conn: unknown, user: Viewer, fields: Record<string, unknown>) => {
    state.updates.push({ user, fields });
    return state.updatedUser;
  },
  setPasswordHash: async (...args: unknown[]) => {
    state.setPasswords.push(args);
  },
  deleteAccount: async (userId: number) => {
    state.deleted.push(userId);
    return true;
  },
}));

const { router } = await import("./routes");
const { HttpError } = await import("../http");
refuseBanned = (): never => {
  throw new HttpError(403, "bannedFromService");
};

const request = (path: string, method = "GET", body?: unknown, cookie = "") =>
  router.handle(
    new Request(`https://sonosphere.test${path}`, {
      method,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
        "x-forwarded-for": "203.0.113.9",
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  );

beforeEach(() => {
  state.user = { ...member };
  state.actor = state.user;
  state.token = "token";
  state.meUser = { username: "member" };
  state.status = { username: "member", changeAfter: 0, shortest: 3, undo: null };
  state.lockedUser = { ...member };
  state.updatedUser = { ...member };
  state.passwordOk = true;
  state.currentPasswordOk = true;
  state.emailTaken = false;
  state.bannedEmail = false;
  state.wait = 0;
  state.rateResults = [];
  state.calls = [];
  state.updates = [];
  state.audits = [];
  state.changes = [];
  state.emailChanges = [];
  state.setPasswords = [];
  state.deleted = [];
  state.ended = [];
  state.woken = 0;
  state.listened = [];
  state.profiles = [];
  state.clears = [];
  state.cleanup = [];
  state.cleanupDeletes = [];
  state.cleanupPreview = { count: 0, examples: [] };
  state.exportBatches = [];
  state.exported = [];
});

test("username status and changes require a signed-in account", async () => {
  expect(await (await request("/api/me/username")).json()).toEqual(state.status);
  expect(state.calls).toEqual(["status:7"]);

  state.updatedUser = { ...member, username: "NewName" };
  const changed = await request("/api/me/username", "POST", { username: "newname" });
  expect(await changed.json()).toEqual({ id: 7, username: "NewName" });
  expect(state.calls).toEqual(["status:7", "change:7:7:newname:false"]);
  expect(state.profiles).toEqual([7]);

  state.user = null;
  state.actor = null;
  expect((await request("/api/me/username")).status).toBe(401);
});

test("a username change needs a confirmed, unsuspended account", async () => {
  state.user = { ...member, emailVerifiedAt: null };
  state.actor = state.user;
  expect((await request("/api/me/username", "POST", { username: "newname" })).status).toBe(403);

  state.user = { ...member, suspended: true };
  state.actor = state.user;
  expect((await request("/api/me/username", "POST", { username: "newname" })).status).toBe(403);

  state.user = member;
  state.actor = admin;
  state.updatedUser = { ...member, username: "newname" };
  const response = await request("/api/me/username", "POST", { username: "newname" });
  expect(await response.json()).toEqual({ id: 7, username: "newname" });
  expect(state.calls).toEqual(["change:7:1:newname:false"]);
});

test("undoing a username change marks it as an undo", async () => {
  state.updatedUser = { ...member, username: "oldname" };
  const response = await request("/api/me/username/undo", "POST", {});
  expect(await response.json()).toEqual({ id: 7, username: "oldname" });
  expect(state.calls).toEqual(["change:7:7:undefined:true"]);
  expect(state.profiles).toEqual([7]);
});

test("username changes are throttled", async () => {
  state.wait = 10;
  const response = await request("/api/me/username", "POST", { username: "newname" });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("10");
  expect(state.calls).toEqual([]);
});

test("profile fields are validated before anything is stored", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ useProfileTheme: "yes" }, "chooseWhetherUseProfileTheme"],
    [{ usernameFont: "unknown-font" }, "chooseUsernameFontFromList"],
    [{ profileAccent: "red" }, "invalidAccent"],
    [{ links: [{ label: "bad", url: "javascript:alert(1)" }] }, "invalidProfileLinks"],
    [{ email: "not-an-email" }, "enterValidEmailAddress"],
    [{ country: "Not a country" }, "pickCountryFromList"],
    [{ dmPolicy: "sometimes" }, "pickWhoMessage"],
    [{ emailNotify: "hourly" }, "pickHowOftenGetEmails"],
    [{ theme: "neon" }, "pickTheme"],
    [{ locale: "xx" }, "pickLanguage"],
    [{ playbackOrder: ["youtube"] }, "pickPlaybackSource"],
  ];
  for (const [body] of cases) {
    const response = await request("/api/me", "PATCH", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
  }
  expect(state.updates).toEqual([]);
});

test("privacy-only changes are stored directly without confirmation", async () => {
  state.user = { ...member, emailVerifiedAt: null };
  state.actor = state.user;
  state.updatedUser = { ...state.user, hideRecent: true, theme: "dark" };
  const response = await request("/api/me", "PATCH", {
    hideRecent: true,
    theme: "dark",
    emailMuted: ["follow", "unknown"],
  });
  expect(await response.json()).toEqual({
    user: { id: member.id, hideRecent: true, theme: "dark", emailMuted: ["follow"] },
  });
  const update = state.updates[0]!;
  expect(update.fields).toMatchObject({ hideRecent: true, theme: "dark", emailMuted: "follow" });
  expect(state.emailChanges).toEqual([]);
  expect(state.profiles).toEqual([7]);
});

test("public changes need a confirmed address", async () => {
  state.user = { ...member, emailVerifiedAt: null };
  state.actor = state.user;
  const response = await request("/api/me", "PATCH", { realname: "New Name" });
  expect(response.status).toBe(403);
  expect(state.updates).toEqual([]);
});

test("public changes are checked again under the profile lock", async () => {
  state.updatedUser = { ...member, realname: "New Name" };
  const response = await request("/api/me", "PATCH", { realname: "New Name", country: "US", pronouns: "they" });
  expect(await response.json()).toEqual({
    user: { id: member.id, realname: "New Name", country: "United States", pronouns: "they" },
  });
  expect(state.calls).toEqual(["lock"]);
  expect(state.updates[0]!.fields).toMatchObject({
    realname: "New Name",
    country: "United States",
    pronouns: "they",
  });
  expect(state.changes).toEqual([[7, "realname", "Member", "New Name", {}]]);
});

test("a country saved before the list existed is kept when other fields change", async () => {
  state.user = { ...member, country: "Old Country" };
  state.actor = state.user;
  await request("/api/me", "PATCH", { realname: "New Name" });
  expect(state.updates[0]!.fields.country).toBeUndefined();
});

test("changing the email address verifies ownership, uniqueness and bans", async () => {
  state.emailTaken = true;
  expect((await request("/api/me", "PATCH", { email: "new@example.test" })).status).toBe(400);

  state.emailTaken = false;
  state.bannedEmail = true;
  expect((await request("/api/me", "PATCH", { email: "new@example.test" })).status).toBe(403);

  state.bannedEmail = false;
  state.rateResults = [-1, 0];
  expect((await request("/api/me", "PATCH", { email: "new@example.test" })).status).toBe(429);
});

test("an email change queues approval and returns only the pending address", async () => {
  state.rateResults = [0, 0];
  const response = await request("/api/me", "PATCH", { email: "New@Example.TEST" });
  expect(await response.json()).toEqual({ user: { id: member.id, pendingEmail: "new@example.test" } });
  expect(state.emailChanges).toEqual([{ user: member, email: "new@example.test" }]);
  expect(state.updates[0]!.fields.digestAt).toBeUndefined();
  expect(state.woken).toBe(1);
});

test("changing the email needs the real account owner", async () => {
  state.user = member;
  state.actor = admin;
  const response = await request("/api/me", "PATCH", { email: "new@example.test" });
  expect(response.status).toBe(403);
  expect(state.emailChanges).toEqual([]);
});

test("a profile change made while credentials changed is refused", async () => {
  state.lockedUser = { ...member, passwordHash: "other" };
  const response = await request("/api/me", "PATCH", { realname: "New Name", email: "new@example.test" });
  expect(response.status).toBe(400);
  expect(state.emailChanges).toEqual([]);
});

test("switching digest frequency resets its clock", async () => {
  state.updatedUser = { ...member, emailNotify: "daily" };
  const response = await request("/api/me", "PATCH", { emailNotify: "daily" });
  expect(await response.json()).toEqual({ user: { id: member.id, emailNotify: "daily" } });
  expect(state.updates[0]!.fields.digestAt).toEqual(expect.any(Number));
});

test("returns only submitted profile fields for the effective viewer while impersonating", async () => {
  state.actor = admin;
  const response = await request("/api/me", "PATCH", {
    links: [{ label: " Site ", url: " https://example.test/ " }],
    profileAccent: null,
    profileAccentEnd: null,
    notifyPopups: false,
    emailMuted: [],
    locale: "",
    playbackOrder: ["spotify", "music", "youtube"],
  });
  expect(await response.json()).toEqual({
    user: {
      id: member.id,
      links: [{ label: "Site", url: "https://example.test/" }],
      profileAccent: null,
      profileAccentEnd: null,
      notifyPopups: false,
      emailMuted: [],
      locale: "",
      playbackOrder: ["spotify", "music", "youtube"],
    },
  });
  expect(state.calls).toEqual(["lock"]);
});

test("stopping impersonation returns the actor and clears the cookie", async () => {
  state.user = member;
  state.actor = admin;
  const response = await request("/api/me/stop-impersonating", "POST", {});
  expect(await response.json()).toEqual({ user: state.meUser });
  expect(state.audits).toHaveLength(1);
  expect(response.headers.getSetCookie()).toEqual(["act_as=; Max-Age=0"]);
  expect(state.calls).toEqual(["me:1:none"]);

  state.user = null;
  state.actor = null;
  expect((await request("/api/me/stop-impersonating", "POST", {})).status).toBe(401);
});

test("changing a password verifies the current one and the minimum length", async () => {
  state.user = { ...member, passwordHash: "" };
  state.actor = state.user;
  expect((await request("/api/me/password", "POST", { next: "new-enough" })).status).toBe(403);

  state.user = member;
  state.actor = member;
  state.currentPasswordOk = false;
  expect((await request("/api/me/password", "POST", { current: "current", next: "new-enough" })).status).toBe(400);

  state.currentPasswordOk = true;
  expect((await request("/api/me/password", "POST", { current: "current", next: "short" })).status).toBe(400);

  const response = await request("/api/me/password", "POST", { current: "current", next: "new-enough" });
  expect(await response.json()).toEqual({ ok: true });
  expect(state.setPasswords).toEqual([[7, "hashed", "hash", "token"]]);
  expect(state.calls).toContain("password-changed:7");
});

test("deleting an account requires the password and clears the session", async () => {
  state.user = { ...member, passwordHash: "" };
  state.actor = state.user;
  expect((await request("/api/me/delete", "POST", {})).status).toBe(403);

  state.user = member;
  state.actor = member;
  state.passwordOk = false;
  expect((await request("/api/me/delete", "POST", { password: "wrong" })).status).toBe(400);

  state.passwordOk = true;
  const response = await request("/api/me/delete", "POST", { password: "correct" });
  expect(await response.json()).toEqual({ ok: true });
  expect(state.deleted).toEqual([7]);
  expect(state.ended).toEqual([""]);
});

test("a member clears their history only with the password", async () => {
  state.passwordOk = false;
  expect((await request("/api/me/clear-scrobbles", "POST", { password: "wrong" })).status).toBe(400);

  state.passwordOk = true;
  const response = await request("/api/me/clear-scrobbles", "POST", { password: "correct" });
  expect(await response.json()).toEqual({ deleted: 12 });
  expect(state.clears).toEqual([{ userId: 7, audit: false }]);
  expect(state.listened).toEqual(["7:scrobbles"]);
});

test("an admin acting as a member clears history without their password and leaves an audit", async () => {
  state.user = member;
  state.actor = admin;
  state.passwordOk = false;
  const response = await request("/api/me/clear-scrobbles", "POST", {});
  expect(await response.json()).toEqual({ deleted: 12 });
  expect(state.clears).toEqual([{ userId: 7, audit: true }]);
  expect(state.audits[1]).toEqual([
    {},
    admin,
    expect.objectContaining({
      action: "user.clear-scrobbles",
      targetId: 7,
      note: "Cleared while acting as this user",
      data: { deleted: 12 },
    }),
  ]);
});

test("cleanup previews duplicates and removes the matching plays", async () => {
  state.cleanupPreview = { count: 3, examples: [{ id: 9, track: "Song", artist: "Artist", playedAt: 1 }] };
  const preview = await request("/api/me/cleanup?kind=duplicates");
  expect(await preview.json()).toEqual(state.cleanupPreview);
  expect(state.cleanup).toEqual([{ userId: 7, kind: "duplicates", range: undefined }]);
  expect(state.cleanupDeletes).toEqual([]);

  const removed = await request("/api/me/cleanup", "POST", { kind: "duplicates" });
  expect(await removed.json()).toEqual({ deleted: 5, receipt: null });
  expect(state.cleanupDeletes).toEqual([{ userId: 7, kind: "duplicates", range: undefined }]);
  expect(state.listened).toEqual(["7:scrobbles"]);
});

test("cleanup ranges use inclusive dates and refuse missing or reversed ones", async () => {
  await request("/api/me/cleanup?kind=range&from=2024-01-01&to=2024-01-31");
  expect(state.cleanup).toEqual([{ userId: 7, kind: "range", range: { from: 1704067200, to: 1706745600 } }]);

  expect((await request("/api/me/cleanup?kind=range&from=2024-01-01")).status).toBe(400);
  expect((await request("/api/me/cleanup?kind=range&from=2024-02-01&to=2024-01-01")).status).toBe(400);
  expect((await request("/api/me/cleanup?kind=everything")).status).toBe(400);
  expect(state.cleanup).toHaveLength(1);
});

test("cleanup asks for a real account owner", async () => {
  state.user = member;
  state.actor = admin;
  expect((await request("/api/me/cleanup?kind=duplicates")).status).toBe(403);
  expect((await request("/api/me/cleanup", "POST", { kind: "duplicates" })).status).toBe(403);
  expect(state.cleanupDeletes).toEqual([]);
});

test("account archives require the signed-in account owner", async () => {
  state.user = state.actor = null;
  expect((await request("/api/me/archive")).status).toBe(401);

  state.user = member;
  state.actor = admin;
  expect((await request("/api/me/archive")).status).toBe(403);
});

test("exports stream one batch at a time as JSON", async () => {
  state.exportBatches = [[{ artist: "A", album: "B", track: "C", timestamp: 1 }]];
  const response = await request("/api/me/export");
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="member-scrobbles.json"');
  expect(await response.text()).toBe('[\n{"artist":"A","album":"B","track":"C","timestamp":1}\n]\n');
  expect(state.exported).toEqual(["scrobbles"]);
});

test("empty exports still produce valid JSON or a CSV header", async () => {
  let response = await request("/api/me/export");
  expect(await response.text()).toBe("[]\n");

  response = await request("/api/me/export?format=csv");
  expect(await response.text()).toBe("artist,album,track,timestamp\n");
});

test("rejects impossible and reversed scrobble export dates before streaming", async () => {
  expect((await request("/api/me/export?from=2024-02-30")).status).toBe(400);
  expect((await request("/api/me/export?to=2024-01-01&from=2024-01-02")).status).toBe(400);
  expect(state.exported).toEqual([]);
});

test("CSV exports quote cells and neutralize spreadsheet formulas", async () => {
  state.exportBatches = [
    [
      { artist: '=HYPERLINK("x")', album: 'say "hi"', track: "-1", timestamp: 5 },
      { artist: "@cmd", album: "A\nB", track: "+1", timestamp: 6 },
    ],
  ];
  const response = await request("/api/me/export?format=csv&what=loved");
  expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="member-loved.csv"');
  expect(await response.text()).toBe(
    'artist,album,track,timestamp\n"\'=HYPERLINK(""x"")","say ""hi""","\'-1","5"\n"\'@cmd","A\nB","\'+1","6"\n'
  );
  expect(state.exported).toEqual(["loved"]);
});

test("exports are throttled", async () => {
  state.wait = 30;
  const response = await request("/api/me/export");
  expect(response.status).toBe(429);
  expect(state.exported).toEqual([]);
});
