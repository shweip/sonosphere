import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { load } from "cheerio";
import type { Me } from "../../lib";
import { AuthContext } from "../../lib";
import * as lib from "../../lib";
import * as base from "../../ui/base";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { t } from "../../i18n";
import { makeMe } from "../test-fixtures";

const responses = new Map<string, unknown>();
const failures = new Map<string, Error>();
const actualLib = { ...lib };
const actualBase = { ...base };
const rowActions = new Map<number, ReturnType<typeof base.useAction>>();
let actionIndex = 0;
const useApi = <T,>(path: string | null) => ({
  data: (path ? (responses.get(path) ?? null) : null) as T | null,
  error: (path ? (failures.get(path) ?? null) : null) as (Error & { status?: number }) | null,
  loading: false,
  reload: () => {},
  setData: () => {},
});

mock.module("../../lib", () => ({ ...actualLib, useApi }));
mock.module("../../ui/base", () => ({
  ...actualBase,
  useAction: () => rowActions.get(actionIndex++) ?? actualBase.useAction(),
}));
afterAll(() => {
  mock.module("../../lib", () => actualLib);
  mock.module("../../ui/base", () => actualBase);
});

const { PrivacySettings } = await import("./privacy");

function render(me: Me = makeMe()) {
  actionIndex = 0;
  return load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <MemoryRouter>
          <PrivacySettings />
        </MemoryRouter>
      </AuthContext.Provider>
    )
  );
}

const checkbox = ($: ReturnType<typeof load>, title: string) => $("input[type=checkbox][aria-label='" + title + "']");

beforeEach(() => {
  responses.clear();
  failures.clear();
  rowActions.clear();
});

test("maps the privacy toggles to the current account", () => {
  const $ = render(makeMe({ hideRecent: false, privateListening: false, shoutsEnabled: true }));
  expect(checkbox($, t("settings.hideRecent")).attr("checked")).toBeUndefined();
  expect(checkbox($, t("settings.privateListening")).attr("checked")).toBeUndefined();
  expect(checkbox($, t("settings.shoutsEnabled")).attr("checked")).toBeDefined();
  expect($("input[type=checkbox][aria-disabled='true']").length).toBe(0);
  expect($("body").text()).toContain(t("settings.dmPolicy"));
});

test("locks hidden recents while private listening is on", () => {
  const $ = render(makeMe({ hideRecent: false, privateListening: true }));
  const hidden = checkbox($, t("settings.hideRecent"));
  expect(hidden.attr("checked")).toBeDefined();
  expect(hidden.attr("aria-disabled")).toBe("true");
  expect(checkbox($, t("settings.privateListening")).attr("checked")).toBeDefined();
});

test("associates each privacy checkbox with its hint", () => {
  const $ = render();
  const options = [
    ["settings.hideRecent", "settings.hideRecentHint"],
    ["settings.privateListening", "settings.privateListeningHint"],
    ["settings.shoutsEnabled", "settings.shoutsEnabledHint"],
  ] as const;
  for (const [title, hint] of options) {
    const hintId = checkbox($, t(title)).attr("aria-describedby");
    expect(hintId).toBeTruthy();
    const description = $("[id]").filter((_, element) => $(element).attr("id") === hintId);
    expect(description.length).toBe(1);
    expect(description.text()).toBe(t(hint));
  }
});

test("says when nothing is blocked", () => {
  responses.set("/blocks", { items: [] });
  const $ = render();
  expect($(".section h2").last().text()).toBe(t("settings.blockedUsers"));
  expect($("body").text()).toContain(t("settings.noBlocks"));
  expect($(".userlist").length).toBe(0);
});

test("lists blocked accounts with an unblock action", () => {
  responses.set("/blocks", {
    items: [
      {
        id: 4,
        username: "blocked",
        realname: "Blocked User",
        country: "DE",
        image: null,
        blockedAt: 1700000000,
      },
    ],
  });
  const $ = render();
  expect($("a[href='/user/blocked']").text()).toBe("blocked");
  expect($("body").text()).toContain("Blocked User");
  expect($("body").text()).toContain(t("settings.unblock"));
});

test("surfaces a failed blocked-users request", () => {
  const error = Object.assign(new Error("Nope"), { status: 500 });
  failures.set("/blocks", error);
  const $ = render();
  expect($(".state.error").text()).toContain(t("common.somethingWrong"));
  expect($(".state.error").text()).toContain("Nope");
  expect($("body").text()).not.toContain(t("settings.noBlocks"));
});

test("keeps pending and error feedback on the affected unblock row", () => {
  responses.set("/blocks", {
    items: ["pending", "failed", "idle"].map((username, id) => ({
      id,
      username,
      realname: null,
      country: null,
      image: null,
      blockedAt: 1700000000,
    })),
  });
  // 0 saves the toggles and 1 pauses scrobbling, so the rows start at 2
  rowActions.set(2, { busy: true, error: "", note: null, run: async () => {} });
  rowActions.set(3, {
    busy: false,
    error: "Could not unblock",
    note: <p role="alert">Could not unblock</p>,
    run: async () => {},
  });

  const $ = render();
  const rows = $(".userlist > li");
  expect(rows.eq(0).find("button").is("[disabled], [aria-disabled='true']")).toBe(true);
  expect(rows.eq(0).find('[role="alert"]').length).toBe(0);
  expect(rows.eq(1).find("button").is("[disabled], [aria-disabled='true']")).toBe(false);
  expect(rows.eq(1).find('[role="alert"]').text()).toBe("Could not unblock");
  expect(rows.eq(2).find("button").is("[disabled], [aria-disabled='true']")).toBe(false);
  expect(rows.eq(2).find('[role="alert"]').length).toBe(0);
});

test("offers pause lengths while scrobbling and a way back while paused", () => {
  const scrobbling = render(makeMe({ scrobblesPausedUntil: null })).text();
  expect(scrobbling).toContain(t("settings.pauseForHour"));
  expect(scrobbling).toContain(t("settings.pauseUntilResumed"));
  expect(scrobbling).not.toContain(t("settings.resumeScrobbling"));

  const forever = render(makeMe({ scrobblesPausedUntil: 0 })).text();
  expect(forever).toContain(t("settings.scrobblingPaused"));
  expect(forever).toContain(t("settings.resumeScrobbling"));
  expect(forever).not.toContain(t("settings.pauseForHour"));

  const until = Math.floor(Date.now() / 1000) + 600;
  expect(render(makeMe({ scrobblesPausedUntil: until })).text()).toContain(
    t("settings.scrobblingPausedUntil", { time: lib.dateTime(until) })
  );
  expect(render(makeMe({ scrobblesPausedUntil: until - 1200 })).text()).toContain(t("settings.pauseForHour"));
});
