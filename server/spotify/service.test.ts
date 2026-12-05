import { afterEach, beforeEach, expect, mock, test } from "bun:test";

const state = {
  kv: new Map<string, unknown>(),
  pending: new Map<string, Record<string, unknown>>(),
  saved: 0,
  release: null as (() => void) | null,
};

mock.module("../kv", () => ({
  attempt: async () => null,
  bump: async () => 0,
  exclusive: async <T>(_name: string, _ttl: number, fn: () => Promise<T>) => fn(),
  getJson: async (key: string) => state.kv.get(key) ?? null,
  getManyJson: async () => [],
  tryReserveCounters: async () => [1, 0, 0],
  readCounter: async () => 0,
  setJson: async (key: string, value: unknown) => {
    state.kv.set(key, structuredClone(value));
  },
  takeJson: async (key: string) => {
    const value = state.kv.get(key) ?? null;
    state.kv.delete(key);
    return value;
  },
  tryBump: async () => 0,
  tryGetJson: async () => null,
}));
mock.module("../listening/service", () => ({ scrobbleMany: async () => ({}), setNowPlaying: async () => {} }));
mock.module("../listening/repo", () => ({ clearNowPlaying: async () => {} }));
mock.module("../seal", () => ({ seal: (s: string) => s, unseal: (s: string) => s }));
mock.module("./repo", () => ({
  takePending: async (key: string) => {
    const row = state.pending.get(key) ?? null;
    state.pending.delete(key);
    return row;
  },
  saveLink: async (row: Record<string, unknown>) => {
    state.saved++;
    return row;
  },
  updateLink: async () => false,
}));

const { finishConnect } = await import("./service");
const realFetch = globalThis.fetch;
const callback = new URLSearchParams({ state: "abc", code: "code" });

beforeEach(() => {
  state.kv.clear();
  state.saved = 0;
  state.release = null;
  const createdAt = Math.floor(Date.now() / 1000);
  state.pending = new Map([
    ["abc", { state: "abc", userId: 7, clientId: "client", verifier: "v", redirectUri: "https://x/cb", createdAt }],
  ]);
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("/api/token")) {
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
      return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: "" });
    }
    return Response.json({ id: "logan", display_name: "Logan" });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a repeated callback waits for the first and reports its outcome", async () => {
  const first = finishConnect(7, callback);
  await settle();
  const repeat = finishConnect(7, callback);
  await settle();
  state.release?.();

  expect(await first).toBe("connected");
  expect(await repeat).toBe("connected");
  expect(state.saved).toBe(1);
});

test("a used sign-in is still expired for anyone else", async () => {
  const first = finishConnect(7, callback);
  await settle();
  state.release?.();
  await first;

  expect(await finishConnect(8, callback)).toBe("expired");
  expect(await finishConnect(null, callback)).toBe("expired");
  expect(await finishConnect(7, new URLSearchParams({ state: "other", code: "code" }))).toBe("expired");
});
