import "../../test-i18n";
import { expect, test } from "bun:test";
import { load } from "cheerio";
import type { Me } from "../../lib";
import { AuthContext } from "../../lib";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { t } from "../../i18n";
import { makeMe } from "../test-fixtures";
import { DataSettings } from "./data";

function render(me: Me = makeMe()) {
  return load(
    renderToStaticMarkup(
      <AuthContext.Provider value={{ me, setMe: () => {}, refresh: () => {} }}>
        <MemoryRouter>
          <DataSettings />
        </MemoryRouter>
      </AuthContext.Provider>
    )
  );
}

test("offers history import and every export format", () => {
  const $ = render();
  expect(
    $(".section h2")
      .map((_, el) => $(el).text())
      .get()
  ).toEqual([
    t("settings.importHistory"),
    t("settings.exportScrobbles"),
    t("settings.exportLoved"),
    t("settings.exportAccountArchive"),
    t("settings.cleanup"),
    t("settings.clearHistory"),
  ]);
  expect($("a[href='/import']").text()).toBe(t("settings.importHistory"));
  expect($("a[href='/api/me/export?format=csv']").attr("download")).toBeDefined();
  expect($("a[href='/api/me/export?format=json']").attr("download")).toBeDefined();
  expect($("a[href='/api/me/export?format=csv&what=loved']").attr("download")).toBeDefined();
  expect($("a[href='/api/me/export?format=json&what=loved']").attr("download")).toBeDefined();
  expect($("a[href='/api/me/archive']").attr("download")).toBeDefined();
  expect($("input[type=password]").length).toBe(1);
  expect(
    $("button")
      .filter((_, el) => $(el).text().includes(t("settings.deleteAllScrobbles")))
      .attr("aria-disabled")
  ).toBeUndefined();
});

test("asks for a password before clearing an account without one", () => {
  const $ = render(makeMe({ hasPassword: false }));
  expect($("input[type=password]").length).toBe(0);
  expect($("a[href='/settings/account']").length).toBe(1);
  expect($("body").text()).toContain(t("settings.clearHint"));
  expect(
    $("button")
      .filter((_, el) => $(el).text().includes(t("settings.deleteAllScrobbles")))
      .attr("aria-disabled")
  ).toBe("true");
});

test("warns that an impersonated account is being cleared", () => {
  const me = makeMe({ username: "target", impersonating: { by: "moderator" }, hasPassword: false });
  const $ = render(me);
  expect($("body").text()).toContain(t("settings.clearHintAs", { name: "target" }));
  expect($("body").text()).toContain(t("settings.deleteAllScrobbles"));
  expect($("input[type=password]").length).toBe(0);
  expect($("body").text()).toContain("target");
  expect($("a[href='/api/me/archive']").length).toBe(0);
  expect($("body").text()).not.toContain(t("settings.cleanup"));
  expect(
    $("button")
      .filter((_, el) => $(el).text().includes(t("settings.deleteAllScrobbles")))
      .attr("aria-disabled")
  ).toBeUndefined();
});
