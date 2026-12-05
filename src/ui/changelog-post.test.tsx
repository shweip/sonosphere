import "../test-markdown";
import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthContext } from "../lib";
import type { Me } from "../../shared/auth";
import { ChangelogArticle } from "./changelog-post";

const post = {
  id: 12,
  title: "Playlists get collaborative",
  body: "Share a **playlist** with friends.",
  author: "owner",
  createdAt: 1_700_000_000,
};

const me = { username: "owner", usernameFont: "default" } as Me;

function render(actions?: Parameters<typeof ChangelogArticle>[0]["actions"]) {
  return load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <ChangelogArticle post={post} actions={actions} />
      </AuthContext.Provider>
    )
  );
}

test("renders a dated, linked changelog entry with markdown", () => {
  const $ = render(<button type="button">Edit</button>);
  expect($("article#post-12").length).toBe(1);
  expect($("h2").text()).toBe("Playlists get collaborative");
  expect($("time").attr("datetime")).toBe(new Date(post.createdAt * 1000).toISOString());
  expect($("article").text()).toContain("owner");
  expect($("strong").text()).toBe("playlist");
  expect($("button").text()).toBe("Edit");
});

test("an unsaved post has no anchor and no actions", () => {
  const $ = load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <ChangelogArticle post={{ ...post, id: undefined, body: "Plain body." }} />
      </AuthContext.Provider>
    )
  );
  expect($("article").attr("id")).toBeUndefined();
  expect($("article").text()).toContain("Plain body.");
  expect($("button").length).toBe(0);
  expect($("time").attr("datetime")).toBeTruthy();
});
