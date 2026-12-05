import "../test-markdown";
import "../test-i18n";
import { beforeEach, expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Me } from "../../shared/auth";
import type { EventPage as EventData } from "../../shared/events";
import type { ApiError } from "../lib";

const lib = await import("../lib");

type Reply = { data?: unknown; error?: ApiError | null };
let reply: (path: string | null) => Reply = () => ({});
let me: Me | null = null;
const paths: (string | null)[] = [];

mock.module("../lib", () => ({
  ...lib,
  useApi: (path: string | null) => {
    paths.push(path);
    const r = reply(path);
    return { data: r.data ?? null, error: r.error ?? null, loading: false, reload: () => {}, setData: () => {} };
  },
  useAuth: () => ({ me, setMe: () => {}, refresh: () => {} }),
  useTitle: () => {},
}));

const { EventPage } = await import("./event-detail");

const attendee = { id: 1, username: "edi", realname: "Edi", country: "FR", image: null };

const event: EventData = {
  id: 9,
  title: "Slowdive live",
  venue: "Paradise",
  city: "Paris",
  country: "FR",
  startsAt: 1800000000,
  timezone: "Europe/Paris",
  timeKnown: true,
  description: "Doors at 8.",
  url: "https://tickets.example/9",
  creator: "edi",
  source: "manual",
  going: 12,
  interested: 4,
  status: null,
  artists: [{ name: "Slowdive", image: null }],
  attendees: { going: [attendee], interested: [] },
  mine: false,
  shoutCount: 3,
};

function render() {
  return load(
    renderToStaticMarkup(
      <MemoryRouter initialEntries={["/event/9"]}>
        <Routes>
          <Route path="/event/:id" element={<EventPage />} />
        </Routes>
      </MemoryRouter>
    )
  );
}

beforeEach(() => {
  paths.length = 0;
  me = null;
  reply = (path) => (path?.startsWith("/event/") ? { data: event } : {});
});

test("renders the event, lineup, attendees and attendance buttons", () => {
  const $ = render();
  expect(paths).toContain("/event/9");
  expect($("h1").text()).toBe("Slowdive live");
  expect($(".hero-sub").text()).toContain("Paradise · Paris, FR");
  expect($(".stats").text()).toContain("12");
  expect($(".stats").text()).toContain("4");
  expect(
    $(".hero button")
      .map((_, b) => $(b).text())
      .get()
  ).toEqual(expect.arrayContaining(["I'm going", "Interested"]));
  expect($("a[href='/music/Slowdive']").length).toBeGreaterThan(0);
  expect($(".main").text()).toContain("Doors at 8.");
  expect($(".side").text()).toContain("Added by edi");
  expect($("a[href='https://tickets.example/9']").text()).toContain("Tickets and information");
  expect($(".side a[href='/user/edi']").length).toBeGreaterThan(0);
  expect($(".side").text()).toContain("Nobody yet.");
});

test("the event owner gets edit and delete instead of a report control", () => {
  me = { id: 1, username: "edi", role: "user" } as Me;
  reply = (path) => (path?.startsWith("/event/") ? { data: { ...event, mine: true } } : {});
  const $ = render();
  expect($("a[href='/event/9/edit']").text()).toContain("Edit event");
  expect(
    $(".hero button")
      .map((_, b) => $(b).text())
      .get()
  ).toContain("Delete event");
  expect($("button").filter((_, b) => $(b).text() === "Report").length).toBe(0);
});

test("an attending listener sees the chosen states", () => {
  reply = (path) => (path?.startsWith("/event/") ? { data: { ...event, status: "going", mine: false } } : {});
  const $ = render();
  expect($(".hero button").first().text()).toContain("Going");
  expect($(".hero button").eq(1).text()).toContain("Interested");
});

test("a listed event names its source and links out", () => {
  reply = (path) =>
    path?.startsWith("/event/") ? { data: { ...event, source: "musicbrainz", mine: false, creator: null } } : {};
  const $ = render();
  expect($(".event-source").text()).toContain("Listed on MusicBrainz");
  expect($("a[href='https://tickets.example/9']").attr("href")).toBe("https://tickets.example/9");
});

test("a deleted creator is named as such", () => {
  reply = (path) =>
    path?.startsWith("/event/") ? { data: { ...event, creator: null, url: "", source: "manual" } } : {};
  const $ = render();
  expect($(".event-source").text()).toContain("a deleted user");
  expect($("a[href='https://tickets.example/9']").length).toBe(0);
});

test("shows the not-found state for a missing event", () => {
  reply = (path) =>
    path?.startsWith("/event/")
      ? { error: Object.assign(new Error("Event not found"), { status: 404 }) satisfies ApiError }
      : {};
  const $ = render();
  expect($(".state.error").text()).toContain("Nothing here.");
  expect($(".state.error").text()).toContain("Event not found");
  expect($("h1").length).toBe(0);
});
