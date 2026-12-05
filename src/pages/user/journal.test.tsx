import "../../test-markdown";
import { expect, test } from "bun:test";
import type { JournalList, JournalPost as JournalPostData } from "../../../shared/journals";
import { installBrowserStubs, renderPage, resetTitles, setApi, setApiError, setAuth, titles } from "../test-utils";

installBrowserStubs();
const { Journal, JournalEditor, JournalPost } = await import("./journal");

const summary = {
  id: 1,
  title: "A year in listening",
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
  comments: 2,
};
const list = (items: JournalList["items"]): JournalList => ({
  items,
  total: items.length,
  limit: 50,
  page: 1,
  offset: 0,
});
const post: JournalPostData = {
  ...summary,
  body: "Hello **journal** readers",
  author: { id: 1, username: "alice", realname: "Alice", country: "US", image: null },
};

function useJournalData() {
  setApi((path) => {
    if (path.startsWith("/user/journal")) return list([{ ...summary, excerpt: "**hello** world" }]);
    if (path.startsWith("/journal/")) return post;
    return null;
  });
}

test("lists journal posts with their links, date and comment count", () => {
  useJournalData();
  const $ = renderPage(<Journal name="alice" mine />);
  expect($(".toolbar h2").text()).toBe("user.yourJournal");
  expect($(".toolbar a[href='/user/alice/journal/new']").length).toBe(1);
  expect($("ul.journal-list > li").length).toBe(1);
  expect($("ul.journal-list h3 a").attr("href")).toBe("/user/alice/journal/1");
  expect($("ul.journal-list h3 a").text()).toBe("A year in listening");
  expect($("ul.journal-list p.muted.small").text()).toContain("user.commentCount");
  expect($("ul.journal-list p.prose").text()).toBe("hello world");
  expect($("ul.journal-list a[href='/user/alice/journal/1']").length).toBe(1);
});

test("uses the owner empty text or the visitor empty text", () => {
  setApi(() => list([]));
  const owner = renderPage(<Journal name="alice" mine />);
  expect(owner(".state.empty").text()).toBe("user.journalEmptyMine");
  const visitor = renderPage(<Journal name="alice" mine={false} />);
  expect(visitor(".state.empty").text()).toBe("user.journalEmpty");
  expect(visitor(".toolbar").length).toBe(0);
});

test("renders a journal post with author, body and owner controls", () => {
  resetTitles();
  useJournalData();
  const $ = renderPage(<JournalPost name="alice" id={1} mine />);
  expect($("article.journal-post h1").text()).toBe("A year in listening");
  expect($("a[href='/user/alice']").text()).toContain("alice");
  expect($(".journal-post .prose").text()).toContain("Hello journal readers");
  expect($(".journal-post .prose strong").text()).toBe("journal");
  expect($(".journal-post a[href='/user/alice/journal/1/edit']").length).toBe(1);
  expect($(".journal-post button").filter((_, b) => $(b).text() === "user.delete").length).toBe(1);
  expect(titles.at(-1)).toBe("common.titleJournal");
});

test("offers reporting instead of editing to other viewers", () => {
  setAuth({ username: "visitor" });
  useJournalData();
  const $ = renderPage(<JournalPost name="alice" id={1} mine={false} />);
  expect($(".journal-post a[href='/user/alice/journal/1/edit']").length).toBe(0);
  expect($(".journal-post button").filter((_, b) => $(b).text() === "user.delete").length).toBe(0);
  expect($("body").text()).toContain("user.reportThisPost");
});

test("shows the missing-post state when the journal API errors", () => {
  resetTitles();
  setApiError({ status: 404, message: "not found" });
  const $ = renderPage(<JournalPost name="alice" id={99} mine />);
  expect($(".state.error").text()).toContain("common.nothingHere");
  expect(titles.at(-1)).toBe("common.titleNotFound");
});

test("does not render the editor for a missing post", () => {
  setApiError({ status: 404, message: "not found" });
  const $ = renderPage(<JournalEditor name="alice" id={99} />);
  expect($(".state.empty").text()).toBe("user.postMissing");
});
