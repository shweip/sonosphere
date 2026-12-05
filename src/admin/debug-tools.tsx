import { useState } from "react";
import type { DatabaseActivity, DatabaseQueryStats, DatabaseSnapshot, DeployHistory } from "../../shared/admin";
import { Button } from "../kit";
import { api, dateTime, num, useApi, useTitle } from "../lib";
import { Async, Empty, Section } from "../ui/base";
import { t } from "./i18n";
import { Badge, SCROLL, TABLE, useFlash } from "./common";
import { RelayMirrors } from "./relay";

const seconds = (n: number | null) => (n === null ? t("admin.databaseUnknown") : num(Math.round(n * 10) / 10));
const ms = (n: number) => num(Math.round(n));
const BAR = "h-1 mt-1 bg-site-sun";
const JOB_TONE: Record<string, string> = {
  success: "border-site-ok bg-[color-mix(in_srgb,var(--ok)_12%,var(--panel))]",
  failure: "border-site-bad bg-[color-mix(in_srgb,var(--bad)_12%,var(--panel))]",
  timed_out: "border-site-bad bg-[color-mix(in_srgb,var(--bad)_12%,var(--panel))]",
};

function Sessions({ rows, statements }: { rows: DatabaseActivity[]; statements: DatabaseQueryStats[] | null }) {
  if (rows.length === 0) return <Empty>{t("admin.databaseIdle")}</Empty>;
  const known = new Set(statements?.map((s) => s.queryId));
  return (
    <div className={SCROLL}>
      <table className={TABLE}>
        <thead>
          <tr>
            <th className="num">{t("admin.databasePid")}</th>
            <th>{t("admin.databaseState")}</th>
            <th>{t("admin.databaseWait")}</th>
            <th>{t("admin.databaseBlockers")}</th>
            <th className="num">{t("admin.databaseQueryAge")}</th>
            <th className="num">{t("admin.databaseTransactionAge")}</th>
            <th>{t("admin.databaseQuery")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.pid}>
              <td className="num">
                {row.pid}
                {row.backendType === "parallel worker" && <Badge>{t("admin.databaseParallel")}</Badge>}
              </td>
              <td className="nowrap">{row.state}</td>
              <td className={row.waitType ? "" : "muted"}>
                {[row.waitType, row.waitEvent].filter(Boolean).join(": ") || t("admin.databaseNoWait")}
              </td>
              <td>
                {row.blockers.length ? (
                  <Badge tone="warn">{row.blockers.join(", ")}</Badge>
                ) : (
                  <span className="muted">{t("admin.databaseNoWait")}</span>
                )}
              </td>
              <td className="num">{seconds(row.querySeconds)}</td>
              <td className="num">{seconds(row.transactionSeconds)}</td>
              <td className="muted small">
                {row.queryId && known.has(row.queryId) ? (
                  <a href={`#query-${row.queryId}`}>{row.queryId}</a>
                ) : (
                  (row.queryId ??
                  (row.fingerprint
                    ? t("admin.databaseFingerprint", { value: row.fingerprint.slice(0, 12) })
                    : t("admin.databaseUnknown")))
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Statements({ rows }: { rows: DatabaseQueryStats[] }) {
  if (rows.length === 0) return <Empty>{t("admin.databaseNoStatements")}</Empty>;
  const top = Math.max(...rows.map((s) => s.totalMs), 1);
  return (
    <div className={SCROLL}>
      <table className={TABLE}>
        <thead>
          <tr>
            <th>{t("admin.databaseStatement")}</th>
            <th className="num">{t("admin.databaseTotalMs")}</th>
            <th className="num">{t("admin.databaseCalls")}</th>
            <th className="num">{t("admin.databaseMeanMs")}</th>
            <th className="num">{t("admin.databaseMaxMs")}</th>
            <th className="num">{t("admin.databaseReadBlocks")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.queryId} id={`query-${s.queryId}`}>
              <td>
                <div className="strong">
                  {[s.operation, s.tables.join(", ")].filter(Boolean).join(": ") || t("admin.databaseUnknown")}
                </div>
                <div className="muted small">{s.queryId}</div>
              </td>
              <td className="num">
                {ms(s.totalMs)}
                <div className={BAR} style={{ width: `${(s.totalMs / top) * 100}%` }} />
              </td>
              <td className="num">{num(s.calls)}</td>
              <td className="num">{ms(s.meanMs)}</td>
              <td className="num">{ms(s.maxMs)}</td>
              <td className="num">{num(s.readBlocks)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DebugTools() {
  const q = useApi<DatabaseSnapshot>("/admin/database-activity");
  const deploys = useApi<DeployHistory>("/admin/deploy-history");
  const restart = useFlash();
  const [restarting, setRestarting] = useState(false);
  const title = t("admin.navDebugTools");
  useTitle(title);
  const refresh = (
    <Button
      kind="btn ghost small"
      type="button"
      onClick={() => {
        q.reload();
        deploys.reload();
      }}
    >
      {t("admin.databaseRefresh")}
    </Button>
  );
  return (
    <Section title={title} aside={refresh}>
      <Section sub title={t("admin.deployHistory")}>
        <Async q={deploys}>
          {({ runs }) => (
            <>
              <p className="muted small">{t("admin.deployHistoryHint")}</p>
              {runs?.length ? (
                runs.map((run) => {
                  const url = `https://github.com/sonosphere-fm/sonosphere/actions/runs/${run.id}`;
                  return (
                    <article className="grid gap-2 border-t border-site-line py-3" key={run.id}>
                      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                        <div>
                          <strong>{run.title}</strong> <Badge>{run.status}</Badge>
                          <div className="muted small">
                            {run.sha.slice(0, 8)} · {dateTime(Date.parse(run.started) / 1000)}
                            {run.author && <> · {t("admin.deployCommitAuthor", { author: run.author })}</>}
                          </div>
                        </div>
                        <a href={url}>{t("admin.deployOpenRun")}</a>
                      </div>
                      {run.jobs?.length ? (
                        <details>
                          <summary className="cursor-pointer">
                            {t("admin.deployJobs", { count: run.jobs.length })}
                          </summary>
                          <ul className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
                            {run.jobs.map((job) => (
                              <li
                                key={job.id}
                                className={`border-s-4 px-3 py-2 wrap-anywhere ${JOB_TONE[job.status] ?? "border-site-muted bg-site-panel"}`}
                              >
                                <a className="font-semibold" href={`${url}/job/${job.id}`}>
                                  {job.name}
                                </a>
                                <div className="muted small">{job.status}</div>
                                {job.failedSteps.length > 0 && (
                                  <ul className="mt-1 list-disc ps-4 text-sm">
                                    {job.failedSteps.map((step, i) => (
                                      <li key={`${i}-${step}`}>{step}</li>
                                    ))}
                                  </ul>
                                )}
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : (
                        <p className="muted small">{t("admin.deployJobsUnavailable")}</p>
                      )}
                    </article>
                  );
                })
              ) : (
                <Empty>{t(runs ? "admin.deployNoRuns" : "admin.deployRunsUnavailable")}</Empty>
              )}
            </>
          )}
        </Async>
      </Section>
      <Async q={q}>
        {({ computeQueryId, sessions, statements, statsSince }) => (
          <>
            <Section sub title={t("admin.databaseSessions")}>
              <p className="muted small">
                {t("admin.databaseSessionsHint")} {t("admin.databaseQuerySetting", { value: computeQueryId })}
              </p>
              <Sessions rows={sessions} statements={statements} />
            </Section>
            <Section sub title={t("admin.databaseStatementStats")}>
              {statsSince && <p className="muted small">{t("admin.databaseStatsSince", { value: statsSince })}</p>}
              {statements ? <Statements rows={statements} /> : <Empty>{t("admin.databaseStatsUnavailable")}</Empty>}
            </Section>
          </>
        )}
      </Async>
      <Section sub title={t("admin.databaseRestart")}>
        <p className="muted small">{t("admin.databaseRestartHint")}</p>
        <Button
          kind="btn danger small"
          type="button"
          loading={restarting}
          onClick={() => {
            if (!window.confirm(t("admin.databaseRestartConfirm"))) return;
            setRestarting(true);
            void restart
              .run(async () => {
                await api("/admin/database-restart", { method: "POST", body: {} });
                return t("admin.databaseRestartQueued");
              })
              .finally(() => setRestarting(false));
          }}
        >
          {t("admin.databaseRestart")}
        </Button>
        {restart.note}
      </Section>
      <RelayMirrors />
    </Section>
  );
}
