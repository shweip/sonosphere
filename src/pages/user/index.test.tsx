import "../../test-markdown";
import { expect, test } from "bun:test";
import type { RecentTrack, TopAlbum, TopArtist, TopTrack } from "../../../shared/listening";
import type { Profile, ProfileDetails } from "../../../shared/users";
import { installBrowserStubs, renderPage, resetTitles, setApi, setApiError, setAuth, titles } from "../test-utils";

installBrowserStubs();
const { UserPage } = await import("./index");

const artist: TopArtist = { id: 1, name: "Cocteau Twins", image: null, playcount: 44, listeners: 10 };
const album: TopAlbum = {
  id: 2,
  title: "Treasure",
  image: null,
  artist: "Cocteau Twins",
  playcount: 30,
  listeners: 8,
};
const track: TopTrack = {
  id: 3,
  title: "Lorelei",
  duration: 220,
  artist: "Cocteau Twins",
  album: "Treasure",
  image: null,
  playcount: 22,
  listeners: 7,
  loved: 0,
};
const recent: RecentTrack = {
  id: 4,
  playedAt: 1_700_000_000,
  trackId: 3,
  title: "Lorelei",
  duration: 220,
  artist: "Cocteau Twins",
  album: "Treasure",
  image: null,
  user: "alice",
  userImage: null,
  loved: 0,
};

const profile: Profile = {
  id: 1,
  username: "alice",
  realname: "Alice",
  country: "GB",
  image: null,
  banner: null,
  about: "Hello from Alice",
  pronouns: "she/her",
  links: [{ label: "Website", url: "https://alice.example" }],
  registeredAt: 1_600_000_000,
  hidden: false,
  locked: false,
  shoutsEnabled: true,
  playcount: 1234,
  artistCount: 50,
  albumCount: 100,
  trackCount: 500,
  lovedCount: 20,
  followers: 10,
  following: 5,
  isFollowing: false,
  followsYou: true,
  nowPlaying: null,
  shoutCount: 3,
  journalCount: 2,
  blocked: false,
  suspended: false,
  banned: false,
  streak: 4,
  taste: { score: 0.8, label: "High", artists: [{ name: "Cocteau Twins", image: null, weight: 4 }] },
  obsession: {
    id: 5,
    comment: "on repeat",
    createdAt: 1_700_000_000,
    trackId: 3,
    title: "Lorelei",
    duration: 220,
    artist: "Cocteau Twins",
    album: "Treasure",
    image: null,
    loved: 0,
  },
};
const details: ProfileDetails = { streak: 4, taste: profile.taste, obsession: profile.obsession };

function useProfile(core: Profile = profile, taste: ProfileDetails["taste"] = details.taste) {
  const data = { ...details, taste };
  setApi((path) => {
    if (path.startsWith("/user/details")) return data;
    if (path.startsWith("/user?") || path === "/user") return core;
    if (path.startsWith("/user/recent")) {
      return { items: [recent], total: 1, limit: 10, page: 1, offset: 0, nowPlaying: null };
    }
    if (path.startsWith("/user/top")) {
      const kind = /kind=([a-z]+)/.exec(path)?.[1];
      const items = kind === "albums" ? [album] : kind === "tracks" ? [track] : [artist];
      return { items, total: 1, limit: 8, page: 1, offset: 0 };
    }
    if (path.startsWith("/shouts"))
      return { items: [], total: 0, limit: 5, page: 1, offset: 0, enabled: true, canModerate: false };
    return null;
  });
}

const route = { route: "/user/alice", path: "/user/:name" };

test("renders the owner profile with stats, tabs and overview sections", () => {
  resetTitles();
  setAuth({ id: 1, username: "alice" });
  useProfile();
  const $ = renderPage(<UserPage tab="overview" />, route);
  expect(titles.at(-1)).toBe("common.titleSubpage");
  expect($(".hero h1").text()).toContain("alice");
  expect($(".kicker").text()).toBe("user.followsYou");
  expect($(".hero-sub").text()).toContain("Alice · she/her · GB");
  expect($(".hero .stats .stat").length).toBe(5);
  expect($(".hero .stats a").eq(0).attr("href")).toBe("/user/alice/library");
  expect($(".hero .stats a").eq(1).attr("href")).toBe("/user/alice/library/artists");
  expect($(".hero .stats a").eq(2).attr("href")).toBe("/user/alice/loved");
  expect($(".hero .stats a").eq(3).attr("href")).toBe("/user/alice/listening-report/stats");
  expect($(".hero .stats a").eq(4).attr("href")).toBe("/user/alice/followers");
  expect($("nav.tabs a").length).toBe(13);
  expect($("nav.tabs a.active").text()).toBe("user.tabOverview");
  expect($(".hero .row a[href='/settings']").text()).toBe("user.editProfile");
  expect($(".hero .row a[href='/settings/appearance#cosmetics']").text()).toBe("user.cosmetics");
  expect($(".hero .row a[href='/scrobble']").text()).toBe("user.scrobbleManually");
  expect($("a[href='/user/alice/library']").length).toBeGreaterThan(0);
  expect($("a[href='/music/Cocteau+Twins']").length).toBeGreaterThan(0);
  expect($("a[href='/music/Cocteau+Twins/_/Lorelei']").length).toBeGreaterThan(0);
  expect($(".profile-about").text()).toContain("Hello from Alice");
  expect($("a[href='https://alice.example']").text()).toBe("Website");
  expect($(".section .taste b").text()).toBe("user.tasteHigh");
  expect($("a[href='/user/alice/earworms']").length).toBeGreaterThan(0);
  const earworm = $(".obsession a[href='/music/Cocteau+Twins/_/Lorelei']");
  expect(earworm.filter(":not([aria-hidden])").text()).toBe("Lorelei");
  expect(earworm.filter("[aria-hidden='true']").attr("tabindex")).toBe("-1");
  expect($("a[href^='/api/feeds/alice/']").length).toBe(5);
});

test("caps the compatibility bar at full width", () => {
  resetTitles();
  setAuth({ id: 1, username: "alice" });
  useProfile(profile, { score: 204.713, label: "Super", artists: [] });
  const $ = renderPage(<UserPage tab="overview" />, route);
  expect($(".taste-bar span").attr("style")).toBe("width:100%");
});

test("shows only public information on a locked profile", () => {
  setAuth({ id: 2, username: "visitor" });
  useProfile({ ...profile, locked: true });
  const $ = renderPage(<UserPage tab="overview" />, route);
  expect($(".hero .stats .stat").length).toBe(1);
  expect($(".hero .stats a").attr("href")).toBe("/user/alice/followers");
  expect($("nav.tabs a[href='/user/alice/library']").length).toBe(0);
  expect($("nav.tabs a[href='/user/alice/listening-report']").length).toBe(0);
  expect($("nav.tabs a[href='/user/alice/journal']").length).toBe(1);
  expect($(".state.empty").text()).toContain("user.listeningPrivate");
  expect($("a[href^='/api/feeds/alice/']").length).toBe(1);
  expect($(".hero .row a[href='/settings']").length).toBe(0);
  expect($("a[href='/messages/to/alice']").length).toBe(1);
});

test("shows the not-found error for a missing profile", () => {
  resetTitles();
  setAuth(null);
  setApiError({ status: 404, message: "no such user" });
  const $ = renderPage(<UserPage tab="overview" />, route);
  expect($(".state.error").text()).toContain("common.nothingHere");
  expect(titles.at(-1)).toBe("common.titleNotFound");
  expect($(".hero").length).toBe(0);
});
