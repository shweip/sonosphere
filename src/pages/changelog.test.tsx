import "../test-markdown";
import { beforeEach, expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { t } from "../i18n";
import { AuthContext } from "../lib";
import type { Me } from "../../shared/auth";
import type { Changelog as ChangelogData } from "../../shared/changelog";

let data = new Map<string, unknown>();
let errors = new Map<string, Error>();

const actual = await import("../lib");
mock.module("../lib", () => ({
  ...actual,
  useApi: <_T,>(path: string | null) => ({
    data: (path ? data.get(path) : null) ?? null,
    error: (path ? errors.get(path) : null) ?? null,
    loading: false,
    reload: () => {},
    setData: () => {},
  }),
}));

const { Changelog } = await import("./changelog");

const post = {
  id: 7,
  title: "New charts",
  body: "Charts got **faster**.",
  author: "admin",
  editor: "",
  createdAt: 1700000000,
  updatedAt: 1700000000,
};

function render(role: Me["role"] = "user"): ReturnType<typeof load> {
  const me = { username: "viewer", role } as Me;
  return load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <MemoryRouter initialEntries={["/changelog"]}>
          <Changelog />
        </MemoryRouter>
      </AuthContext.Provider>
    )
  );
}

beforeEach(() => {
  data = new Map();
  errors = new Map();
});

test("renders changelog posts with their text and title", () => {
  data.set("/changelog?page=1", { items: [post], total: 1, limit: 10 } satisfies ChangelogData);
  const $ = render();
  expect($("h1").text()).toBe(t("dev.changelogHeading"));
  expect($("article#post-7 h2").text()).toBe("New charts");
  expect($("article#post-7").text()).toContain("Charts got");
  expect($("article#post-7 strong").text()).toBe("faster");
  expect($("a[href='/admin/changelog']").length).toBe(0);
});

test("shows management links to admins", () => {
  data.set("/changelog?page=1", { items: [post], total: 1, limit: 10 } satisfies ChangelogData);
  const $ = render("admin");
  expect($("a[href='/admin/changelog']").length).toBe(1);
  expect($("a[href='/admin/changelog/new']").length).toBe(1);
  expect($("a[href='/admin/changelog/7/edit']").length).toBe(1);
});

test("shows an empty state when there are no posts", () => {
  data.set("/changelog?page=1", { items: [], total: 0, limit: 10 } satisfies ChangelogData);
  const $ = render();
  expect($(".state.empty").text()).toBe(t("dev.changelogEmpty"));
});

test("surfaces a failed request with a retry control", () => {
  errors.set("/changelog?page=1", new Error("changelog unavailable"));
  const $ = render();
  expect($("[role=alert]").text()).toContain("changelog unavailable");
  expect($("[role=alert]").text()).toContain(t("common.tryAgain"));
});
