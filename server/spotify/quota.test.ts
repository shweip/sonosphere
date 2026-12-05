import { expect, test } from "bun:test";
import { setJson } from "../kv";
import { quotaSnapshot, reserve } from "./quota";

test("concurrent requests share a batch without exceeding either learned ceiling", async () => {
  const ceiling = (limit: number | null) => ({ limit, strikeAt: 0, raisedAt: 0 });
  await setJson(
    "spotify-quota",
    {
      player: { burst: ceiling(4), day: ceiling(null) },
      catalogue: { burst: ceiling(null), day: ceiling(7) },
    },
    60_000
  );

  const client = crypto.randomUUID();
  const player = await Promise.all(Array.from({ length: 12 }, () => reserve(client, "player")));
  const catalogue = await Promise.all(Array.from({ length: 12 }, () => reserve(client, "catalogue")));

  expect(player.flatMap((slot) => (slot ? [slot.used.burst] : []))).toEqual([1, 2, 3]);
  expect(catalogue.flatMap((slot) => (slot ? [slot.used.day] : []))).toEqual([1, 2, 3, 4, 5, 6]);
  expect(await quotaSnapshot(client, "player")).toEqual([
    expect.objectContaining({ window: "burst", used: 3, budget: 3 }),
    expect.objectContaining({ window: "day", used: 3, budget: null }),
  ]);
  expect(await quotaSnapshot(client, "catalogue")).toEqual([
    expect.objectContaining({ window: "burst", used: 6, budget: null }),
    expect.objectContaining({ window: "day", used: 6, budget: 6 }),
  ]);
});
