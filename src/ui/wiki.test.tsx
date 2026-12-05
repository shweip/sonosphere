import "../test-i18n";
import "../test-markdown";
import { expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import * as lib from "../lib";
import { AuthContext } from "../lib";
import type { Me } from "../../shared/auth";
import type { WikiHistory } from "../../shared/wiki";
import type { ApiError } from "../lib";

let result: { data: WikiHistory | null; error: ApiError | null; loading: boolean } = {
  data: null,
  error: null,
  loading: false,
};

mock.module("../lib", () => ({
  ...lib,
  useApi: () => ({ ...result, reload: () => {}, setData: () => {} }),
}));

const { WikiPage, WikiSummary } = await import("./wiki");
const { WikiDiff } = await import("./wiki-diff");

function render(children: Parameters<typeof renderToStaticMarkup>[0], me: Me | null = null) {
  return load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <MemoryRouter>{children}</MemoryRouter>
      </AuthContext.Provider>
    )
  );
}

const me = { username: "owner", role: "user" } as Me;

const history: WikiHistory = {
  locked: false,
  more: false,
  versions: [
    { id: 9, version: 2, content: "Made in **Sheffield**.", createdAt: 1_700_000_000, author: "owner" },
    { id: 8, version: 1, content: "Early draft.", createdAt: 1_600_000_000, author: null },
  ],
};

test("a wiki diff shows literal markdown additions and removals in order", () => {
  const before = { ...history.versions[1]!, content: "Intro\n**Old**\nMiddle\nOld ending" };
  const after = { ...history.versions[0]!, content: "Intro\n<script>new</script>\nMiddle\nNew ending" };
  const $ = render(<WikiDiff before={before} after={after} />);

  expect($("h3").text()).toBe("Changes from version 1 to version 2");
  expect(
    $(".wiki-diff-same")
      .map((_, line) => $(line).text())
      .get()
  ).toEqual(["Intro", "Middle"]);
  expect($(".wiki-diff-removed").first().text()).toContain("**Old**");
  expect($(".wiki-diff-added").first().text()).toContain("<script>new</script>");
  expect($("script").length).toBe(0);
});

test("a missing wiki invites the reader to start it", () => {
  const $ = render(<WikiSummary wiki={null} to="/music/Artist/_/Album/wiki" />);
  expect($("p.muted").text()).toContain("There's no wiki for this yet.");
  expect($("a").text()).toContain("Start it");
  expect($("a").attr("href")).toBe("/music/Artist/_/Album/wiki");
});

test("a short wiki links straight to the full page", () => {
  const $ = render(<WikiSummary wiki={{ content: "Made in **Sheffield**." }} to="/wiki" flush />);
  expect($("p").text()).toContain("Made in Sheffield.");
  expect($("p strong").text()).toBe("Sheffield");
  expect($("p").text()).toContain("View wiki");
  expect($("p").attr("class")).toContain("m-0");
});

test("a long wiki is trimmed at a word and offers more", () => {
  const $ = render(<WikiSummary wiki={{ content: "word ".repeat(120) }} to="/wiki" />);
  expect($("p").text()).toContain("…");
  expect($("p").text()).toContain("Read more");
  expect($("p").text().length).toBeLessThan(520);
});

test("wiki pages show the latest version, history and guest login prompt", () => {
  result = { data: history, error: null, loading: false };
  const $ = render(<WikiPage type="album" id={3} title="Bryter Layter" />);
  expect($(".main").text()).toContain("Made in Sheffield.");
  expect($(".main").text()).toContain("Version 2");
  expect($("aside.side").text()).toContain("History");
  expect($("aside.side").text()).toContain("Version 1");
  expect($(".main").text()).toContain("Log in to edit this wiki.");
  expect(
    $("button")
      .map((_, b) => $(b).text())
      .get()
  ).not.toContain("Edit wiki");
});

test("a signed-in listener can edit an unlocked page", () => {
  result = { data: history, error: null, loading: false };
  const $ = render(<WikiPage type="album" id={3} title="Bryter Layter" />, me);
  expect(
    $("button")
      .map((_, b) => $(b).text())
      .get()
  ).toContain("Edit wiki");
  expect($(".main").text()).not.toContain("Log in to edit this wiki.");
});

test("locked pages cannot be edited by regular users", () => {
  result = { data: { ...history, locked: true }, error: null, loading: false };
  const $ = render(<WikiPage type="album" id={3} title="Bryter Layter" />, me);
  expect(
    $("button")
      .map((_, b) => $(b).text())
      .get()
  ).not.toContain("Edit wiki");
  expect($("aside.side").text()).toContain("Version 2");
});

test("empty histories explain that nobody has written yet", () => {
  result = { data: { versions: [], locked: false, more: false }, error: null, loading: false };
  const $ = render(<WikiPage type="track" id={4} title="Northern Sky" />, me);
  expect($(".main").text()).toContain("Nobody has written a wiki for Northern Sky yet.");
  expect($("aside.side").text()).toContain("No versions yet.");
  expect(
    $("button")
      .map((_, b) => $(b).text())
      .get()
  ).toContain("Write the wiki");
});

test("a failed history request shows the error state", () => {
  result = { data: null, error: Object.assign(new Error("History unavailable"), { status: 500 }), loading: false };
  const $ = render(<WikiPage type="album" id={3} title="Bryter Layter" />);
  expect($(".state.error").text()).toContain("History unavailable");
  expect($(".state.error").text()).toContain("Something went wrong");
});
