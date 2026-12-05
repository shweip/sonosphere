import { beforeEach, expect, mock, test } from "bun:test";
import type { Viewer } from "../http";

const member = {
  id: 7,
  username: "member",
  banned: false,
  suspended: false,
  role: "user",
  isAdmin: false,
} as Viewer;
const admin = { ...member, id: 1, username: "admin", role: "admin", isAdmin: true } as Viewer;

const state = {
  user: member as Viewer | null,
  actor: member as Viewer | null,
  hop: null as string | null,
  disconnected: true,
  calls: [] as string[],
};

mock.module("../auth/session", () => ({
  viewerOf: async () => ({ user: state.user, actor: state.actor }),
  impersonating: (user: Viewer | null, actor: Viewer | null) => !!user && !!actor && user.id !== actor.id,
  tokenOf: () => "",
}));
mock.module("../site/roles", () => ({
  isStaff: (u: Viewer | null) => !!u && !u.banned && (u.isAdmin || u.role === "moderator"),
  isAdmin: (u: Viewer | null) => !!u && !u.banned && u.isAdmin,
}));
mock.module("../site/audit", () => ({ audit: async () => {} }));
mock.module("../kv", () => ({
  attempt: async () => true,
  hits: async () => 0,
  hitWindows: async () => 0,
  rateWindows: async () => [],
}));
mock.module("./service", () => ({
  redirectFor: () => "https://sonosphere.test/api/spotify/callback",
  validClientId: () => true,
  connectUrl: async (userId: number) => {
    state.calls.push(`connect:${userId}`);
    return "https://accounts.spotify.test/authorize";
  },
  callbackHop: async (userId: number | null) => {
    state.calls.push(`hop:${userId}`);
    return state.hop;
  },
  finishConnect: async (userId: number | null) => {
    state.calls.push(`finish:${userId}`);
    return "connected";
  },
  playerToken: async (userId: number) => {
    state.calls.push(`token:${userId}`);
    return { token: "provider-token", expiresAt: 123 };
  },
  playingNow: async () => ({ connected: false, playing: null }),
  diagnostics: async (userId: number) => {
    state.calls.push(`diagnostics:${userId}`);
    return { state: "scheduled" };
  },
  seek: async () => false,
  syncNow: async () => null,
  disconnect: async (userId: number) => {
    state.calls.push(`disconnect:${userId}`);
    return state.disconnected;
  },
}));

const { router } = await import("./routes");

function request(path: string, method = "GET", body?: Record<string, unknown>) {
  return router.handle(
    new Request(`https://sonosphere.test${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
  );
}

beforeEach(() => {
  state.user = member;
  state.actor = admin;
  state.hop = null;
  state.disconnected = true;
  state.calls = [];
});

const protectedRoutes = [
  { method: "POST", path: "/api/spotify/connect", body: { clientId: "client-id" } },
  { method: "GET", path: "/api/spotify/token" },
  { method: "GET", path: "/api/spotify/callback?state=state&code=code" },
  { method: "DELETE", path: "/api/spotify" },
] as const;

test("Spotify diagnostics are available to a regular user and require a session", async () => {
  state.actor = member;
  const path = "/api/spotify/diagnostics?userId=1";
  const response = await request(path);
  expect(response.status).toBe(200);
  expect(state.calls).toEqual(["diagnostics:7"]);
  state.user = state.actor = null;
  expect((await request(path)).status).toBe(401);
  expect(state.calls).toEqual(["diagnostics:7"]);
});

for (const route of protectedRoutes) {
  test(`${route.method} ${route.path} rejects impersonated credential access`, async () => {
    const response = await request(route.path, route.method, "body" in route ? route.body : undefined);
    expect(response.status).toBe(403);
    expect(state.calls).toEqual([]);
  });
}

test("the account owner can connect Spotify", async () => {
  state.actor = member;
  const response = await request("/api/spotify/connect", "POST", { clientId: "client-id" });
  expect(response.status).toBe(200);
  expect(state.calls).toEqual(["connect:7"]);
});

test("the account owner can read the Spotify player token", async () => {
  state.actor = member;
  const response = await request("/api/spotify/token");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ token: "provider-token", expiresAt: 123 });
  expect(state.calls).toEqual(["token:7"]);
});

test("the account owner can disconnect Spotify", async () => {
  state.actor = member;
  const response = await request("/api/spotify", "DELETE");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(state.calls).toEqual(["disconnect:7"]);
});

test("Spotify disconnect reports lock contention without claiming success", async () => {
  state.actor = member;
  state.disconnected = false;
  const response = await request("/api/spotify", "DELETE");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: false });
  expect(state.calls).toEqual(["disconnect:7"]);
});

test("the account owner can finish the Spotify callback", async () => {
  state.actor = member;
  const response = await request("/api/spotify/callback?state=state&code=code");
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/settings/applications?spotify=connected");
  expect(state.calls).toEqual(["hop:7", "finish:7"]);
});

test("an anonymous Spotify callback can still hop to the originating address", async () => {
  state.user = null;
  state.actor = null;
  state.hop = "https://primary.test/api/spotify/callback?state=state&code=code&hop=1";
  const response = await request("/api/spotify/callback?state=state&code=code");
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(state.hop);
  expect(state.calls).toEqual(["hop:null"]);
});
