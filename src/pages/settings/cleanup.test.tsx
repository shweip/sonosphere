import "../../test-i18n";
import { expect, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { t } from "../../i18n";
import { CleanupSettings } from "./cleanup";

function render() {
  return load(
    renderToStaticMarkup(
      <MemoryRouter>
        <CleanupSettings />
      </MemoryRouter>
    )
  );
}

test("offers duplicate, short and date-range cleanup", () => {
  const $ = render();
  expect($(".section h2").text()).toBe(t("settings.cleanup"));
  for (const key of ["cleanupDuplicates", "cleanupShort", "cleanupRange"] as const)
    expect($("body").text()).toContain(t(`settings.${key}`));
  expect($("input[type=date]").length).toBe(2);
  expect($("button").filter((_, el) => $(el).text() === t("settings.cleanupCheckDuplicates")).length).toBe(1);
  expect($("button").filter((_, el) => $(el).text() === t("settings.cleanupCheckShort")).length).toBe(1);
});

test("the date range cannot be checked until both dates are chosen", () => {
  const $ = render();
  const button = $("button").filter((_, el) => $(el).text() === t("settings.cleanupCheckRange"));
  expect(button.attr("aria-disabled")).toBe("true");
});
