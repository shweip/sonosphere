import { expect, mock, test } from "bun:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { DatabaseSnapshot } from "../../shared/admin";
import * as real from "../lib";

const result: {
  data: DatabaseSnapshot | null;
  error: Error | null;
  loading: boolean;
  reload: () => void;
} = { data: null, error: null, loading: false, reload: () => {} };
const paths: string[] = [];

mock.module("../lib", () => ({
  ...real,
  useApi: (path: string) => {
    paths.push(path);
    if (path === "/admin/deploy-history") {
      return {
        ...result,
        error: null,
        data: {
          runs: [
            {
              id: 10,
              sha: "12345678",
              author: "Sonia Example",
              title: "New release",
              started: "2026-12-03T12:00:00Z",
              status: "failure",
              jobs: [
                { id: 11, name: "database-load", status: "failure", failedSteps: ["Run database load tests"] },
                { id: 12, name: "build", status: "success", failedSteps: [] },
                { id: 13, name: "report", status: "skipped", failedSteps: [] },
              ],
            },
          ],
        },
      };
    }
    if (path.startsWith("/admin/relay-mirrors"))
      return { ...result, data: { items: [], total: 0, limit: 25 }, error: null };
    return result;
  },
}));

const { DebugTools } = await import("./debug-tools");

const snapshot: DatabaseSnapshot = {
  computeQueryId: "on",
  statsSince: "2026-11-30 09:00 UTC",
  sessions: [
    {
      queryId: "abc123",
      fingerprint: null,
      pid: 42,
      backendType: "client backend",
      state: "active",
      waitType: "Lock",
      waitEvent: "relation",
      blockers: [77],
      querySeconds: 1.24,
      transactionSeconds: null,
    },
    {
      queryId: null,
      fingerprint: "0123456789abcdef",
      pid: 43,
      backendType: "parallel worker",
      state: "idle",
      waitType: null,
      waitEvent: null,
      blockers: [],
      querySeconds: null,
      transactionSeconds: 3.2,
    },
  ],
  statements: [
    {
      queryId: "abc123",
      operation: "SELECT",
      tables: ["users", "scrobbles"],
      calls: 3,
      totalMs: 12.4,
      meanMs: 4.1,
      maxMs: 9.9,
      readBlocks: 5,
    },
  ],
};

function render() {
  return load(
    renderToStaticMarkup(
      <MemoryRouter>
        <DebugTools />
      </MemoryRouter>
    )
  );
}

test("renders database sessions and statement statistics", () => {
  paths.length = 0;
  result.data = snapshot;
  result.error = null;
  const $ = render();
  expect(paths).toEqual(["/admin/database-activity", "/admin/deploy-history", "/admin/relay-mirrors?page=1"]);
  expect($("h3").text()).toContain("ListenBrainz mirrors");
  expect($("h2").first().text()).toBe("Debug tools");
  expect($("article").text()).toContain("By Sonia Example");
  expect($("article details:not([open]) summary").text()).toBe("CI jobs (3)");
  expect($("article a[href$='/job/12']").parent().text()).toBe("buildsuccess");
  expect($("article a[href$='/job/13']").parent().text()).toBe("reportskipped");
  expect($("a[href$='/runs/10/job/11']").text()).toBe("database-load");
  expect($("body").text()).toContain("Run database load tests");
  expect($("body").text()).toContain("Query ID setting: on");
  expect($("tbody tr").length).toBe(3);
  const sessions = $("table").first().find("tbody tr");
  expect(sessions.first().text()).toContain("42");
  expect(sessions.first().text()).toContain("Lock: relation");
  expect(sessions.first().text()).toContain("77");
  expect(sessions.first().text()).toContain("1.2");
  expect(sessions.first().text()).toContain("abc123");
  expect(sessions.first().find('a[href="#query-abc123"]').length).toBe(1);
  expect(sessions.last().text()).toContain("Unavailable");
  expect(sessions.last().text()).toContain("Parallel worker");
  expect(sessions.last().text()).toContain("None reported");
  expect(sessions.last().text()).toContain("Fingerprint 0123456789ab");
  expect(sessions.last().text()).not.toContain("0123456789abcdef");
  expect($("body").text()).toContain("Statistics reset: 2026-11-30 09:00 UTC");
  const statement = $("table").last().find("tbody tr").first();
  expect(statement.text()).toContain("SELECT: users, scrobbles");
  expect(statement.text()).toContain("12");
  expect(statement.text()).toContain("3");
  expect(statement.text()).toContain("4");
  expect(statement.text()).toContain("10");
  expect(statement.text()).toContain("5");
  expect(statement.find("[style]").attr("style")).toContain("width:100%");
});

test("empty snapshots explain that there was nothing to show", () => {
  result.data = { computeQueryId: "off", sessions: [], statements: [], statsSince: null };
  result.error = null;
  const $ = render();
  expect($("body").text()).toContain("No other queries were active when sampled.");
  expect($("body").text()).toContain("No completed statements have been recorded yet.");
  expect($("table").length).toBe(0);
});

test("missing statement statistics fall back to the unavailable notice", () => {
  result.data = { computeQueryId: "off", sessions: snapshot.sessions, statements: null, statsSince: null };
  result.error = null;
  const $ = render();
  expect($("body").text()).toContain("Statement statistics are unavailable");
  expect($("table").length).toBe(1);
  expect($("body").text()).not.toContain("Statistics reset");
});

test("a failed snapshot still leaves the restart controls available", () => {
  result.data = null;
  result.error = Object.assign(new Error("Database unreachable"), { status: 503 });
  const $ = render();
  expect($(".state.error").text()).toContain("Database unreachable");
  expect($("body").text()).toContain("Restart PostgreSQL");
  expect($("body").text()).toContain("Interrupts active queries");
  expect($("table").length).toBe(0);
});
