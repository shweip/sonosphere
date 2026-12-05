import { beforeEach, expect, mock, setSystemTime, test } from "bun:test";

const store = new Map<string, unknown>();
const scrobbled: { track: string; timestamp?: number }[] = [];

mock.module("../kv", () => ({
  attempt: async () => true,
  exclusive: async () => null,
  getManyJson: async () => [],
  getJson: async (key: string) => store.get(key) ?? null,
  setJson: async (key: string, value: unknown) => {
    store.set(key, structuredClone(value));
  },
  takeJson: async (key: string) => {
    const value = store.get(key) ?? null;
    store.delete(key);
    return value;
  },
}));
mock.module("../listening/service", () => ({
  setNowPlaying: async () => null,
  scrobbleMany: async (_userId: number, inputs: { track: string; timestamp?: number }[]) => {
    scrobbled.push(...inputs.map(({ track, timestamp }) => ({ track, timestamp })));
    return inputs.map(() => ({ accepted: true }));
  },
}));
mock.module("../listening/repo", () => ({ clearNowPlaying: async () => {} }));
mock.module("./repo", () => ({}));
mock.module("../seal", () => ({ seal: () => "", unseal: () => "" }));
mock.module("./quota", () => ({
  groupOf: () => "",
  pace: async () => {},
  quotaSnapshot: async () => [],
  QuotaStoreUnavailable: class extends Error {},
  refused: async () => {},
  reserve: async () => null,
  spent: async () => {},
}));
mock.module("./playback", () => ({
  invalidatePlayback: async () => {},
  isPlaybackCurrent: async () => false,
  mirroredKey: (id: number) => `m:${id}`,
  PlaybackCache: class {},
  playbackGeneration: async () => 0,
}));
mock.module("./request", () => ({ spotifyFetch: async () => new Response() }));

const { followLocal } = await import("./service");

const T0 = 1_800_000_000;
const song = (track: string, duration: number) => ({ artist: "Band", track, album: "", duration });
const poll = (at: number, progress: number, track: string, duration: number, local = true) => {
  setSystemTime(new Date(at * 1000));
  const input = song(track, duration);
  return followLocal(1, { progress_ms: progress * 1000, item: { is_local: local } }, input);
};

beforeEach(() => {
  store.clear();
  scrobbled.length = 0;
});

test("an unfinished local file requests a follow-up when it can qualify", async () => {
  expect(await poll(T0, 10, "short", 40)).toBe(10);
  expect(await poll(T0 + 10, 20, "short", 40)).toBeUndefined();
  expect(await poll(T0 + 15, 25, "short", 40)).toBeUndefined();
  expect(await poll(T0 + 30, 5, "streamed", 40, false)).toBeUndefined();
  expect(scrobbled).toEqual([{ track: "short", timestamp: T0 - 10 }]);
});

test("a local file scrobbles once enough of it has played, stamped with its start", async () => {
  await poll(T0, 20, "a", 200);
  expect(scrobbled).toEqual([]);
  await poll(T0 + 60, 80, "a", 200);
  expect(scrobbled).toEqual([]);
  await poll(T0 + 120, 140, "a", 200);
  await poll(T0 + 180, 200, "a", 200);
  expect(scrobbled).toEqual([{ track: "a", timestamp: T0 - 20 }]);
});

test("a short local file that played through scrobbles when the next track starts after it ended", async () => {
  await poll(T0, 10, "short", 70);
  await poll(T0 + 75, 15, "next", 300, false);
  expect(scrobbled).toEqual([{ track: "short", timestamp: T0 - 10 }]);
});

test("a skipped local file does not scrobble, and streamed tracks are left to the history import", async () => {
  await poll(T0, 10, "skipped", 300);
  await poll(T0 + 60, 20, "streamed", 300, false);
  await poll(T0 + 240, 200, "streamed", 300, false);
  expect(scrobbled).toEqual([]);
});

test("pausing keeps the play, and repeating the track counts again", async () => {
  await poll(T0, 10, "loop", 100);
  await poll(T0 + 120, 40, "loop", 100);
  expect(scrobbled).toEqual([]);
  await poll(T0 + 150, 70, "loop", 100);
  expect(scrobbled).toEqual([{ track: "loop", timestamp: T0 - 10 }]);
  await poll(T0 + 240, 60, "loop", 100);
  expect(scrobbled).toEqual([
    { track: "loop", timestamp: T0 - 10 },
    { track: "loop", timestamp: T0 + 180 },
  ]);
});
