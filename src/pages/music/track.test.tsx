import "../../test-markdown";
import "../../test-i18n";
import { beforeEach, expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { PlayerProvider } from "../../player";
import type { ApiError } from "../../lib";
import type { TrackPage as TrackData } from "../../../shared/catalog";
import type { WikiHistory } from "../../../shared/wiki";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 },
  configurable: true,
});

const lib = await import("../../lib");

type Reply = { data?: unknown; error?: ApiError | null };
let reply: (path: string | null) => Reply = () => ({});
const paths: (string | null)[] = [];

mock.module("../../lib", () => ({
  ...lib,
  useApi: (path: string | null) => {
    paths.push(path);
    const r = reply(path);
    return { data: r.data ?? null, error: r.error ?? null, loading: false, reload: () => {}, setData: () => {} };
  },
  useAuth: () => ({ me: null, setMe: () => {}, refresh: () => {} }),
  useTitle: () => {},
}));

const { TrackPage } = await import("./track");

const track: TrackData = {
  id: 21,
  title: "Alison",
  artist: "Slowdive",
  guests: ["Rachel Goswell"],
  duration: 213,
  album: "Souvlaki",
  image: "a".repeat(32),
  artistImage: null,
  listeners: 1200,
  playcount: 5400,
  userPlaycount: 0,
  loved: false,
  loves: 42,
  tags: [{ name: "shoegaze", count: 3 }],
  myTags: [],
  wiki: null,
  albums: [{ id: 11, title: "Souvlaki", image: null, artist: "Slowdive" }],
  similar: [
    {
      id: 22,
      title: "Machine Gun",
      duration: 250,
      artist: "Slowdive",
      album: "Souvlaki",
      image: null,
      playcount: 200,
      listeners: 100,
      loved: 0,
    },
  ],
  trend: [],
  topListeners: [{ id: 7, username: "edi", realname: "Edi", country: "FR", image: null, playcount: 12 }],
  shoutCount: 4,
};

const wiki: WikiHistory = {
  versions: [{ id: 1, version: 1, content: "A shoegaze classic.", createdAt: 1700000000, author: "edi" }],
  locked: false,
  more: false,
};

function render(tab: "overview" | "wiki" = "overview") {
  return load(
    renderToStaticMarkup(
      <MemoryRouter initialEntries={["/music/Slowdive/_/Alison"]}>
        <PlayerProvider>
          <Routes>
            <Route path="/music/:artist/_/:track" element={<TrackPage tab={tab} />} />
          </Routes>
        </PlayerProvider>
      </MemoryRouter>
    )
  );
}

beforeEach(() => {
  paths.length = 0;
  reply = (path) => {
    if (path?.startsWith("/track?")) return { data: track };
    if (path?.startsWith("/wiki")) return { data: wiki };
    return {};
  };
});

test("renders the track hero, credits, facts and related sections", () => {
  const $ = render();
  expect(paths).toContain("/track?artist=Slowdive&track=Alison");
  expect($("h1").text()).toBe("Alison");
  expect($(".hero a[href='/music/Slowdive']").first().text()).toBe("Slowdive");
  expect($(".hero").text()).toContain("feat.");
  expect($(".hero a[href='/music/Rachel+Goswell']").text()).toBe("Rachel Goswell");
  expect($(".hero").text()).toContain("1.2K");
  expect($(".hero a[href='/music/Slowdive/Souvlaki']").text()).toContain("Souvlaki");
  expect($(".hero-tabs a[href='/music/Slowdive/_/Alison/+wiki']").text()).toBe("Wiki");
  expect($(".main").text()).toContain("3:33");
  expect($(".main").text()).toContain("42 listeners");
  expect($(".main").text()).toContain("Machine Gun");
  expect($(".main").text()).toContain("Souvlaki");
  expect($("a[href='/user/edi']").length).toBeGreaterThan(0);
  expect($("div[hidden] h2").text()).toBe("Lyrics");
});

test("an unknown duration is described as such", () => {
  reply = (path) => (path?.startsWith("/track?") ? { data: { ...track, duration: 0, guests: [] } } : {});
  const $ = render();
  expect($(".main").text()).toContain("Unknown");
  expect($(".hero").text()).not.toContain("feat.");
});

test("the wiki tab renders the track wiki", () => {
  const $ = render("wiki");
  expect(paths).toContain("/wiki?type=track&id=21");
  expect($(".main").text()).toContain("A shoegaze classic.");
  expect($(".side h3").text()).toBe("History");
});

test("shows the not-found state for a missing track", () => {
  reply = (path) =>
    path?.startsWith("/track?")
      ? { error: Object.assign(new Error("Track not found"), { status: 404 }) satisfies ApiError }
      : {};
  const $ = render();
  expect($(".state.error").text()).toContain("Nothing here.");
  expect($(".state.error").text()).toContain("Track not found");
  expect($("h1").length).toBe(0);
});
