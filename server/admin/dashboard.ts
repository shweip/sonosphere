import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Router, fail } from "../http";
import { adminOnly, owner, staff } from "../guards";
import { pg } from "../db/client";
import { now } from "../util";
import { auditRows } from "../site/repo";
import { audit } from "../site/audit";
import { activity, newestUsers, totals } from "./dashboard.repo";
import { mailStats } from "../mail/routes";
import { deployHistory } from "./deploy-history";
import type { Dashboard, DatabaseActivity, DatabaseQueryStats, DatabaseSnapshot, Ok } from "../../shared/admin";

export const router = new Router({ jsonOnly: true });
const DAY = 86400;

router.get("/api/admin/deploy-history", async (c) => {
  owner(c);
  adminOnly(c, "database.manage");
  return deployHistory();
});

router.post<Ok>("/api/admin/database-restart", async (c) => {
  owner(c);
  const admin = adminOnly(c, "database.manage");
  const directory = process.env.DATABASE_RESTART_QUEUE;
  if (!directory) return fail(503, "databaseRestartUnavailable");
  const pending = join(directory, "database-restart.pending");
  const handled = await stat(join(directory, "database-restart.handled")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (handled) return fail(409, "databaseRestartPending");
  await audit(admin, { action: "database.restart.request", targetType: "site" });
  try {
    await mkdir(pending);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(409, "databaseRestartPending");
    throw error;
  }
  return { ok: true };
});

router.get<DatabaseSnapshot>("/api/admin/database-activity", async (c) => {
  owner(c);
  adminOnly(c, "database.manage");
  const rows = await pg<(DatabaseActivity & { computeQueryId: string; statsEnabled: boolean })[]>`
    SELECT current_setting('compute_query_id') AS "computeQueryId",
           to_regclass('public.pg_stat_statements') IS NOT NULL AND
             'pg_stat_statements' = ANY(string_to_array(replace(current_setting('shared_preload_libraries'), ' ', ''), ',')) AS "statsEnabled",
           pid, query_id::text AS "queryId", backend_type AS "backendType", state,
           CASE WHEN query_id IS NULL THEN md5(nullif(query, '')) END AS fingerprint,
           wait_event_type AS "waitType", wait_event AS "waitEvent",
           CASE WHEN wait_event_type = 'Lock' THEN pg_blocking_pids(pid) ELSE ARRAY[]::int[] END AS blockers,
           CASE WHEN state = 'active' THEN round(extract(epoch FROM statement_timestamp() - query_start), 1)::float8 END AS "querySeconds",
           round(extract(epoch FROM statement_timestamp() - xact_start), 1)::float8 AS "transactionSeconds"
    FROM pg_stat_activity
    WHERE datname = current_database() AND backend_type IN ('client backend', 'parallel worker')
      AND (state IN ('active', 'idle in transaction', 'idle in transaction (aborted)') OR pid = pg_backend_pid())
    ORDER BY (pid = pg_backend_pid()) DESC, xact_start NULLS LAST, pid
    LIMIT 51
  `;
  const [observer, ...sessions] = rows;
  const { computeQueryId, statsEnabled } = observer;
  const activity = sessions.map(({ computeQueryId: _setting, statsEnabled: _stats, ...session }) => session);
  if (!statsEnabled) return { computeQueryId, sessions: activity, statements: null, statsSince: null };

  const activeIds = activity.flatMap((session) => (session.queryId ? [session.queryId] : []));
  const statements = await pg<DatabaseQueryStats[]>`
    WITH ranked AS (
      SELECT queryid, min(query) AS query, sum(calls)::float8 AS calls,
             sum(total_exec_time) AS total_ms, max(max_exec_time) AS max_ms,
             sum(shared_blks_read)::float8 AS read_blocks
      FROM public.pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND toplevel AND queryid IS NOT NULL
      GROUP BY queryid
      ORDER BY (queryid = ANY(${activeIds}::bigint[])) DESC, sum(total_exec_time) DESC
      LIMIT 75
    )
    SELECT queryid::text AS "queryId", upper(substring(query from '^\\s*(SELECT|INSERT|UPDATE|DELETE|WITH|MERGE)\\y')) AS operation,
           ARRAY(SELECT DISTINCT c.relname::text
                 FROM regexp_matches(query, '\\y(?:FROM|JOIN|UPDATE|INTO)\\s+(?:"?public"?\\.)?"?([a-z_][a-z_0-9]*)', 'gi') AS m
                 JOIN pg_class c ON c.relname = m[1]
                 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
                 ORDER BY c.relname::text LIMIT 8) AS tables,
           calls, total_ms AS "totalMs", total_ms / nullif(calls, 0) AS "meanMs", max_ms AS "maxMs", read_blocks AS "readBlocks"
    FROM ranked ORDER BY total_ms DESC
  `;
  const [info] = await pg<{ since: string }[]>`SELECT stats_reset::text AS since FROM public.pg_stat_statements_info`;
  return { computeQueryId, sessions: activity, statements, statsSince: info.since };
});

router.get<Dashboard>("/api/admin/dashboard", async (c) => {
  staff(c, "dashboard.read");
  const t = now();
  const today = Math.floor(t / DAY) * DAY;
  return {
    totals: await totals(t),
    series: await activity(today - 29 * DAY, 30),
    recentUsers: await newestUsers(8),
    recentActions: await auditRows(undefined, 10, 0),
    mail30: await mailStats(t - 30 * DAY),
  };
});
