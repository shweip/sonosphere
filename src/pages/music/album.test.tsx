import "../../test-markdown";
import "../../test-i18n";
import { beforeEach, expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { PlayerProvider } from "../../player";
import type { ApiError } from "../../lib";
import type { AlbumPage as AlbumData } from "../../../shared/catalog";
import type { WikiHistory } from "../../../shared/wiki";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 },
  configurable: true,
});

const lib = await import("../../lib");

type Reply = { data?: unknown; error?: ApiError | null };
let reply: (path: string | null) => Reply = () => ({});
const paths: (string | null)[] = [];
let signedIn = false;

mock.module("../../lib", () => ({
  ...lib,
  useApi: (path: string | null) => {
    paths.push(path);
    const r = reply(path);
    return { data: r.data ?? null, error: r.error ?? null, loading: false, reload: () => {}, setData: () => {} };
  },
  useAuth: () => ({ me: signedIn ? { id: 7, name: "listener" } : null, setMe: () => {}, refresh: () => {} }),
  useTitle: () => {},
}));

const { AlbumPage } = await import("./album");

const album: AlbumData = {
  id: 11,
  title: "Souvlaki",
  artist: "Slowdive",
  mbid: "mbid-123",
  image: "a".repeat(32),
  releaseDate: "1993-06-17",
  artistImage: null,
  imageCount: 2,
  listeners: 1200,
  playcount: 5400,
  userPlaycount: 0,
  listenedTrackCount: 0,
  tags: [{ name: "shoegaze", count: 9 }],
  myTags: [],
  wiki: null,
  tracks: [
    {
      position: 1,
      id: 21,
      title: "Alison",
      duration: 213,
      artist: "Slowdive",
      album: "Souvlaki",
      image: null,
      playcount: 900,
      listeners: 300,
      loved: 0,
    },
  ],
  duration: 213,
  otherAlbums: [{ id: 12, title: "Just for a Day", image: null, artist: "Slowdive", listeners: 400 }],
  trend: [],
  topListeners: [],
  shoutCount: 0,
};

const wiki: WikiHistory = {
  versions: [{ id: 1, version: 1, content: "A dreamy debut.", createdAt: 1700000000, author: "edi" }],
  locked: false,
  more: false,
};

function render(tab: "overview" | "wiki" | "images" = "overview") {
  return load(
    renderToStaticMarkup(
      <MemoryRouter initialEntries={["/music/Slowdive/Souvlaki"]}>
        <PlayerProvider>
          <Routes>
            <Route path="/music/:artist/:album" element={<AlbumPage tab={tab} />} />
          </Routes>
        </PlayerProvider>
      </MemoryRouter>
    )
  );
}

beforeEach(() => {
  paths.length = 0;
  signedIn = false;
  reply = (path) => {
    if (path?.startsWith("/album")) return { data: album };
    if (path?.startsWith("/wiki")) return { data: wiki };
    return {};
  };
});

test("renders the album hero, facts and tracklist", () => {
  const $ = render();
  expect(paths).toContain("/album?artist=Slowdive&album=Souvlaki");
  expect($("h1").text()).toBe("Souvlaki");
  expect($(".hero a[href='/music/Slowdive']").text()).toBe("Slowdive");
  expect($(".hero").text()).toContain("1.2K");
  expect($(".hero").text()).toContain("5.4K");
  expect($(".hero-tabs a[href='/music/Slowdive/Souvlaki/+images']").text()).toBe("Images");
  expect($(".main").text()).toContain("Release date");
  expect($(".main").text()).toContain("Jun 17, 1993");
  expect($(".main").text()).toContain("1 track, 3:33");
  expect($(".main").text()).toContain("Alison");
  expect($(".main").text()).not.toContain("listed track");
  expect($(".main").text()).toContain("More by Slowdive");
  expect($("a[href='https://musicbrainz.org/mbid/mbid-123']").text()).toBe("MusicBrainz");
  expect($(".mhero-open").length).toBe(0);
});

test("shows personal coverage of listed tracks only when there are tracks to count", () => {
  signedIn = true;
  let data: AlbumData = { ...album, listenedTrackCount: 1 };
  reply = (path) => (path?.startsWith("/album") ? { data } : {});
  expect(render()(".main").text()).toContain("You've scrobbled 1 of 1 listed track on this album");

  data = { ...album, tracks: [], duration: 0 };
  expect(render()(".main").text()).not.toContain("listed track");
});

test("the wiki tab renders the wiki history instead of the tracklist", () => {
  const $ = render("wiki");
  expect(paths).toContain("/wiki?type=album&id=11");
  expect($(".main").text()).toContain("A dreamy debut.");
  expect($(".side h3").text()).toBe("History");
  expect($(".side").text()).toContain("Version 1");
  expect($(".main").text()).not.toContain("Release date");
});

test("shows the not-found state for a missing album", () => {
  reply = (path) =>
    path?.startsWith("/album")
      ? { error: Object.assign(new Error("Album not found"), { status: 404 }) satisfies ApiError }
      : {};
  const $ = render();
  expect($(".state.error").text()).toContain("Nothing here.");
  expect($(".state.error").text()).toContain("Album not found");
  expect($("h1").length).toBe(0);
});
