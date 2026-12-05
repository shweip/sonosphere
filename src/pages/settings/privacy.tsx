import { Button, Select } from "../../kit";
import { api, dateTime, useApi, useAuth } from "../../lib";
import { t, type MessageKey } from "../../i18n";
import { Async, Section, useAction } from "../../ui/base";
import { UserList } from "../../ui/lists";
import type { BlockResult, Blocks } from "../../../shared/blocks";
import { SCROBBLE_PAUSES, scrobblesPaused, type ScrobblePause } from "../../../shared/listening";
import { CheckOption, useSaveProfile } from "./shared";

const DM_POLICIES: [string, MessageKey][] = [
  ["everyone", "settings.dmEveryone"],
  ["requests", "settings.dmRequests"],
  ["following", "settings.dmFollowing"],
  ["nobody", "settings.dmNobody"],
];

export function PrivacySettings() {
  const { me } = useAuth();
  const { act, save } = useSaveProfile();
  return (
    <>
      <Section title={t("settings.privacy")}>
        <div className="form">
          <CheckOption
            title={t("settings.hideRecent")}
            checked={me!.hideRecent || me!.privateListening}
            disabled={me!.privateListening}
            onChange={(hideRecent) => save({ hideRecent })}
          >
            {t("settings.hideRecentHint")}
          </CheckOption>
          <CheckOption
            title={t("settings.privateListening")}
            checked={me!.privateListening}
            onChange={(privateListening) => save({ privateListening })}
          >
            {t("settings.privateListeningHint")}
          </CheckOption>
          <CheckOption
            title={t("settings.shoutsEnabled")}
            checked={me!.shoutsEnabled}
            onChange={(shoutsEnabled) => save({ shoutsEnabled })}
          >
            {t("settings.shoutsEnabledHint")}
          </CheckOption>
          <label>
            {t("settings.dmPolicy")}
            <Select
              label={t("settings.dmPolicyLabel")}
              value={me!.dmPolicy}
              onChange={(v) => save({ dmPolicy: v })}
              options={DM_POLICIES.map(([v, l]) => [v, t(l)])}
            />
          </label>
          {act.note}
        </div>
      </Section>
      <PauseScrobbling />
      <BlockedUsers />
    </>
  );
}

const PAUSE_LABELS: Record<keyof typeof SCROBBLE_PAUSES, MessageKey> = {
  hour: "settings.pauseForHour",
  eightHours: "settings.pauseForEightHours",
  untilResumed: "settings.pauseUntilResumed",
};

function PauseScrobbling() {
  const { me, setMe } = useAuth();
  const act = useAction({ immediate: true });
  const until = me!.scrobblesPausedUntil;
  const paused = scrobblesPaused(until, Date.now() / 1000);
  const pause = (length: keyof typeof SCROBBLE_PAUSES | null) =>
    act.run(async () => {
      const r = await api<ScrobblePause>("/me/scrobble-pause", { body: { pause: length } });
      setMe((current) => current && { ...current, ...r });
    });
  let status = t("settings.pauseScrobblingHint");
  if (paused)
    status = until ? t("settings.scrobblingPausedUntil", { time: dateTime(until) }) : t("settings.scrobblingPaused");
  return (
    <Section title={t("settings.pauseScrobbling")}>
      <p className="muted small">{status}</p>
      <div className="row">
        {paused ? (
          <Button kind="btn" type="button" loading={act.busy} onClick={() => pause(null)}>
            {t("settings.resumeScrobbling")}
          </Button>
        ) : (
          (Object.keys(PAUSE_LABELS) as (keyof typeof SCROBBLE_PAUSES)[]).map((length) => (
            <Button key={length} kind="btn ghost" type="button" disabled={act.busy} onClick={() => pause(length)}>
              {t(PAUSE_LABELS[length])}
            </Button>
          ))
        )}
      </div>
      {act.note}
    </Section>
  );
}

function BlockedUsers() {
  const q = useApi<Blocks>("/blocks");
  return (
    <Section title={t("settings.blockedUsers")}>
      <p className="muted small">{t("settings.blockedHint")}</p>
      <Async q={q}>
        {(d) =>
          d.items.length ? (
            <UserList items={d.items} extra={(u) => <UnblockUser username={u.username} onUnblock={q.reload} />} />
          ) : (
            <p className="muted">{t("settings.noBlocks")}</p>
          )
        }
      </Async>
    </Section>
  );
}

function UnblockUser({ username, onUnblock }: { username: string; onUnblock: () => void }) {
  const act = useAction({ immediate: true });
  const unblock = () =>
    act.run(async () => {
      await api<BlockResult>("/block", { body: { username, block: false } });
      onUnblock();
    });
  return (
    <div>
      <Button kind="link small" type="button" loading={act.busy} onClick={unblock}>
        {t("settings.unblock")}
      </Button>
      {act.note}
    </div>
  );
}
