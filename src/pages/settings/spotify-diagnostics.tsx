import { Suspense, useState } from "react";
import type { SpotifyDiagnostics as Snapshot } from "../../../shared/spotify";
import { t } from "../../i18n";
import { Button } from "../../kit";
import { dateTime, num, useApi } from "../../lib";
import { Async } from "../../ui/base";

const timestamp = (at: number | null) => (at ? dateTime(at) : t("settings.spotifyDebugUnknown"));
const count = (value: number | null) => (value === null ? t("settings.spotifyDebugUnknown") : num(value));

function Details() {
  const q = useApi<Snapshot>("/spotify/diagnostics");
  return (
    <Async q={q}>
      {(d) => (
        <div className="grid gap-3 mt-2">
          <div className="row">
            <strong>{t(`settings.spotifyDebugState_${d.state}`)}</strong>
            <Button kind="btn ghost small" onClick={q.reload}>
              {t("settings.spotifyDebugRefresh")}
            </Button>
          </div>
          <div className="grid gap-1 text-sm">
            <p>{t("settings.spotifyDebugCaptured", { time: timestamp(d.capturedAt) })}</p>
            <p>{t("settings.spotifyDebugActivity", { time: timestamp(d.lastActive) })}</p>
            <p>
              {t("settings.spotifyDebugLastSuccess", {
                time: timestamp(d.lastSuccess === null ? null : d.lastSuccess / 1000),
              })}
            </p>
            <p>{t("settings.spotifyDebugLastImport", { time: timestamp(d.lastImport) })}</p>
            <p>{t("settings.spotifyDebugRecentDue", { time: timestamp(d.recentDue) })}</p>
            <p>{t("settings.spotifyDebugPlayingDue", { time: timestamp(d.playingDue) })}</p>
            <p>
              {t("settings.spotifyDebugWorkerNext", {
                time: timestamp(d.workerNext === null ? null : d.workerNext / 1000),
              })}
            </p>
            <p>
              {d.worker
                ? t("settings.spotifyDebugWorker", {
                    result: t(`settings.spotifyDebugWorker_${d.worker.state}`),
                    time: timestamp(d.worker.at),
                  })
                : t("settings.spotifyDebugNoWorker")}
            </p>
            {d.paging && <p>{t("settings.spotifyDebugPaging")}</p>}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {(["recent", "playing"] as const).map((kind) => {
              const check = d.checks[kind];
              return (
                <div className="bg-site-panel p-3" key={kind}>
                  <strong>{t(`settings.spotifyDebugCheck_${kind}`)}</strong>
                  {check ? (
                    <>
                      <p>
                        {timestamp(check.at / 1000)}: {t(`settings.spotifyDebugResult_${check.result}`)}
                      </p>
                      {check.baseSeconds !== null && check.pace !== null && (
                        <p className="text-sm">
                          {t("settings.spotifyDebugPace", {
                            minutes: num(check.baseSeconds / 60),
                            multiplier: num(Math.round(check.pace * 100) / 100),
                          })}
                        </p>
                      )}
                    </>
                  ) : (
                    <p>{t("settings.spotifyDebugNoCheck")}</p>
                  )}
                </div>
              );
            })}
          </div>
          <p className="muted small">{t("settings.spotifyDebugQuotaHint")}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {(["player", "catalogue"] as const).map((group) => (
              <div className="bg-site-panel p-3" key={group}>
                <strong>{t(`settings.spotifyDebugQuota_${group}`)}</strong>
                {d.quotas[group].restUntil && (
                  <p>{t("settings.spotifyDebugRestUntil", { time: timestamp(d.quotas[group].restUntil) })}</p>
                )}
                {d.quotas[group].windows.map((w) => (
                  <div className="mt-2 text-sm" key={w.window}>
                    <strong>{t(`settings.spotifyDebugWindow_${w.window}`)}</strong>
                    <p>
                      {t("settings.spotifyDebugUsage", {
                        used: count(w.used),
                        budget: count(w.budget),
                        ceiling: count(w.ceiling),
                      })}
                    </p>
                    <p>{t("settings.spotifyDebugReset", { time: timestamp(w.resetAt) })}</p>
                    <p>{t("settings.spotifyDebugRefusal", { time: timestamp(w.lastRefusal) })}</p>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </Async>
  );
}

export function SpotifyDiagnostics() {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">{t("settings.spotifyDebugTitle")}</summary>
      {open && (
        <Suspense fallback={<p>{t("settings.spotifyDebugLoading")}</p>}>
          <Details />
        </Suspense>
      )}
    </details>
  );
}
