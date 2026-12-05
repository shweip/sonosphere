import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { SpotifyDiagnostics } from "./spotify-diagnostics";
import { Button, Input, Select, useConfirm } from "../../kit";
import { CopyField, selectContents } from "../../ui/copy-field";
import { ago, api, copyText, date, num, useApi, type Ok } from "../../lib";
import { SESSION_LABEL_MAX, type ApiApp, type AppOk, type Apps, type ListenToken } from "../../../shared/apps";
import type { RelayDelivery } from "../../../shared/relay";
import { useTurnstile } from "../../ui/turnstile";
import { oauthStart } from "../../ui/oauth";
import { locale, t, tx, type MessageKey } from "../../i18n";
import {
  DISCORD_INVITE,
  PRESENCE_ACTIVITY_TYPES,
  PRESENCE_DETAILS,
  PRESENCE_LAYOUTS,
  type DiscordStatus,
  type DiscordToggle,
  type PresenceActivityType,
  type PresenceDetails,
  type PresenceLayout,
  type PresencePreferencesPatch,
  type PresenceStatus,
  type PresenceToggle,
} from "../../../shared/discord";
import type {
  SpotifyConnect,
  SpotifyConnectBody,
  SpotifyLink,
  SpotifyStatus,
  SpotifySynced,
} from "../../../shared/spotify";
import type { MusicConnectBody, MusicKind, MusicStatus } from "../../../shared/music";
import { Arrow, ChevDownIcon, ChevronIcon, Spinner } from "../../icons";
import { Async, Section, useAction } from "../../ui/base";
import { CheckOption } from "./shared";

const clock = (at: number) => new Date(at * 1000).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });

// The tab mounts every panel, but their status is only needed once the card can be seen. The set lives outside the
// component so a panel that suspends while loading comes back still visible instead of observing again.
const seenCards = new Set<string>();

function useVisible<T extends HTMLElement>(key: string) {
  const ref = useRef<T>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const visible = seenCards.has(key) || typeof IntersectionObserver === "undefined";
  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        seenCards.add(key);
        bump();
        observer.disconnect();
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [key, visible]);
  return [ref, visible] as const;
}

// What /api/spotify/callback reports back in ?spotify=.
const SPOTIFY_OUTCOME: Record<string, { ok: boolean; text: MessageKey }> = {
  connected: { ok: true, text: "settings.spotifyConnected" },
  denied: { ok: false, text: "settings.spotifyDenied" },
  expired: { ok: false, text: "settings.spotifyExpired" },
  forbidden: { ok: false, text: "settings.spotifyForbidden" },
  failed: { ok: false, text: "settings.spotifyFailed" },
};
const SPOTIFY_DASHBOARD = "https://developer.spotify.com/dashboard";
const SPOTIFY_QUOTA_MODES = "https://developer.spotify.com/documentation/web-api/concepts/quota-modes";

function SpotifySetup({
  redirectUri,
  initial,
  playback,
  onConnect,
  busy,
  note,
}: {
  redirectUri: string;
  initial: string;
  playback: boolean;
  onConnect: (clientId: string, playback: boolean) => void;
  busy: boolean;
  note: ReactNode;
}) {
  const [id, setId] = useState(initial);
  const [copied, setCopied] = useState(false);
  const [play, setPlay] = useState(playback);

  const copy = () =>
    copyText(redirectUri).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect(id.trim(), play);
  };

  return (
    <>
      <p>
        {tx("settings.spotifyIntro", {
          quotaModes: (
            <a href={SPOTIFY_QUOTA_MODES} target="_blank" rel="noreferrer">
              {t("settings.spotifyQuotaModes")}
            </a>
          ),
        })}
      </p>
      <ol className="steps">
        <li>
          {tx("settings.spotifyStep1", {
            dashboard: (
              <a href={SPOTIFY_DASHBOARD} target="_blank" rel="noreferrer">
                {t("settings.spotifyDashboard")}
              </a>
            ),
          })}
        </li>
        <li>{tx("settings.spotifyStep2", { create: <b>{t("settings.spotifyCreateApp")}</b> })}</li>
        <li>
          {tx("settings.spotifyStep3", {
            redirect: <b>{t("settings.spotifyRedirectUris")}</b>,
            add: <b>{t("settings.spotifyAdd")}</b>,
          })}
          <span className="copy-row">
            <code onClick={selectContents}>{redirectUri}</code>
            <Button kind="btn ghost small" type="button" onClick={copy}>
              {copied ? t("settings.copied") : t("settings.copy")}
            </Button>
          </span>
        </li>
        <li>
          {tx("settings.spotifyStep4", {
            question: <b>{t("settings.spotifyApiQuestion")}</b>,
            webApi: <b>Web API</b>,
            playbackSdk: <b>Web Playback SDK</b>,
            save: <b>{t("settings.spotifySave")}</b>,
          })}
        </li>
        <li>
          {tx("settings.spotifyStep5", {
            settings: <b>{t("settings.spotifySettings")}</b>,
            clientId: <b>{t("settings.spotifyClientId")}</b>,
          })}
        </li>
      </ol>
      <form className="form" onSubmit={submit}>
        <label>
          {t("settings.spotifyClientId")}
          <Input
            value={id}
            onChange={(e) => setId(e.target.value)}
            required
            maxLength={64}
            placeholder={t("settings.spotifyClientIdPlaceholder")}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="check">
          <Input type="checkbox" checked={play} onChange={(e) => setPlay(e.target.checked)} />{" "}
          {t("settings.spotifyPlayback")}
        </label>
        {note}
        <div className="row">
          <Button kind="btn" loading={busy}>
            {t("settings.connectSpotify")}
          </Button>
        </div>
      </form>
      <p className="muted small">
        {tx("settings.spotifyOtherAccount", { userManagement: <b>{t("settings.spotifyUserManagement")}</b> })}
      </p>
    </>
  );
}

type SpotifyOn = Extract<SpotifyStatus, { enabled: true }>;

const MUSIC_KINDS: [MusicKind, MessageKey][] = [
  ["subsonic", "settings.musicServerKindSubsonic"],
  ["jellyfin", "settings.musicServerKindJellyfin"],
];

function MusicServerSettings() {
  const [cardRef, visible] = useVisible<HTMLDivElement>("music");
  const q = useApi<MusicStatus>(visible ? "/music" : null);
  const act = useAction();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<MusicConnectBody>({
    kind: "subsonic",
    url: "",
    username: "",
    password: "",
  });

  const connect = () =>
    act.run(async () => {
      q.setData(await api<MusicStatus>("/music", { body: form }));
      setEditing(false);
      setForm({ ...form, url: "", username: "", password: "" });
      window.dispatchEvent(new Event("spin:playback-source"));
      return t("settings.musicServerConnected");
    });

  const disconnect = () =>
    act.run(async () => {
      await api<Ok>("/music", { method: "DELETE" });
      q.setData({ connected: false });
      setEditing(false);
      window.dispatchEvent(new Event("spin:playback-source"));
      return t("settings.musicServerDisconnected");
    });

  const edit = (d: Extract<MusicStatus, { connected: true }>) => {
    setForm({ kind: d.kind, url: d.url, username: d.username, password: "" });
    setEditing(true);
  };

  const kindName = (kind: MusicKind) =>
    t(MUSIC_KINDS.find(([value]) => value === kind)?.[1] ?? "settings.musicServerTitle");

  let badge = null;
  if (q.data)
    badge = q.data.connected ? (
      <span className="badge">{t("settings.badgeConnected")}</span>
    ) : (
      <span className="badge off">{t("settings.badgeNotConnected")}</span>
    );

  return (
    <Service
      cardRef={cardRef}
      name={t("settings.musicServerTitle")}
      blurb={t("settings.musicServerBlurb")}
      badge={badge}
      open={false}
    >
      <Async q={q}>
        {(d) =>
          d.connected && !editing ? (
            <div className="form">
              <p>
                {tx("settings.musicServerConnectedTo", { name: <b>{d.name || kindName(d.kind)}</b> })}{" "}
                {d.version && <span className="muted small">{d.version}</span>}
              </p>
              <p className="muted small">
                {kindName(d.kind)} · {d.url} · {d.username}
              </p>
              <p className="muted small">{t("settings.musicServerNote")}</p>
              {act.note}
              <div className="row">
                <Button kind="btn ghost" onClick={() => edit(d)}>
                  {t("settings.musicServerChange")}
                </Button>
                <Button kind="btn ghost" onClick={disconnect}>
                  {t("settings.disconnect")}
                </Button>
              </div>
            </div>
          ) : (
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault();
                connect();
              }}
            >
              <p>{t("settings.musicServerIntro")}</p>
              <label>
                {t("settings.musicServerKind")}
                <Select
                  label={t("settings.musicServerKind")}
                  value={form.kind}
                  onChange={(v) => setForm({ ...form, kind: v as MusicKind })}
                  options={MUSIC_KINDS.map(([value, label]) => [value, t(label)])}
                />
              </label>
              <label>
                {t("settings.musicServerUrl")}
                <Input
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder="https://music.example.com"
                  required
                  maxLength={500}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label>
                {t("settings.musicServerUsername")}
                <Input
                  value={form.username}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                  required
                  maxLength={100}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label>
                {t("settings.musicServerPassword")}
                <Input
                  type="password"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  required
                  maxLength={500}
                  autoComplete="off"
                />
              </label>
              {act.note}
              <div className="row">
                <Button kind="btn" loading={act.busy}>
                  {t("settings.connect")}
                </Button>
                {editing && (
                  <Button kind="btn ghost" type="button" onClick={() => setEditing(false)}>
                    {t("common.cancel")}
                  </Button>
                )}
              </div>
              <p className="muted small">{t("settings.musicServerPasswordHint")}</p>
            </form>
          )
        }
      </Async>
    </Service>
  );
}

function SpotifySettings() {
  const { hash } = useLocation();
  const [cardRef, visible] = useVisible<HTMLDivElement>("spotify");
  const q = useApi<SpotifyStatus>(visible ? "/spotify" : null);
  const act = useAction();
  const [sp, setSp] = useSearchParams();
  const [redo, setRedo] = useState(false);
  const outcome = SPOTIFY_OUTCOME[sp.get("spotify") ?? ""];

  const connect = (clientId: string, playback: boolean) =>
    act.run(async () => {
      const body: SpotifyConnectBody = { clientId, playback };
      const r = await api<SpotifyConnect>("/spotify/connect", { body });
      window.location.href = r.url;
    });

  const sync = (s: SpotifyOn) =>
    act.run(async () => {
      const r = await api<SpotifySynced>("/spotify/sync", { method: "POST" });
      q.setData({ ...s, link: r.link });
      if (r.imported) return t("settings.spotifyImported", { count: r.imported });
      if (r.link.broken) throw new Error(t("settings.badgeNeedsAttention"));
      if (r.imported === null && !r.link.restingUntil) {
        throw new Error(t("settings.spotifySyncFailed"));
      }
      return r.link.restingUntil ? t("settings.spotifyWaitNothing") : t("settings.spotifyNothingNew");
    });

  const disconnect = () =>
    act.run(async () => {
      const r = await api<{ ok: boolean }>("/spotify", { method: "DELETE" });
      if (!r.ok) throw new Error(t("settings.tryAgain"));
      window.dispatchEvent(new Event("spin:playback-source"));
      setSp({}, { replace: true });
      setRedo(false);
      const cur = q.data;
      if (cur?.enabled) q.setData({ ...cur, link: null });
      q.reload();
    });

  const linked = (s: SpotifyOn, l: SpotifyLink) => (
    <>
      <p>
        {tx("settings.spotifyAuthorizedAs", { name: <b>{l.account.name}</b> })}{" "}
        <span className="muted small">{t("settings.since", { date: date(l.connectedAt) })}</span>
      </p>
      <p className="muted small">
        {l.lastSyncSuccess
          ? t("settings.spotifyLastSyncSuccess", { ago: ago(l.lastSyncSuccess / 1000) })
          : t("settings.spotifyNoSyncSuccess")}
      </p>
      {l.lastSyncError && (
        <p className="muted small">{t("settings.spotifyLastSyncError", { ago: ago(l.lastSyncError / 1000) })}</p>
      )}
      {l.lastImport && (
        <p className="muted small">{t("settings.spotifyLastImport", { ago: ago(l.lastImport), count: l.imported })}</p>
      )}
      <SpotifyDiagnostics key={l.connectedAt} />
      {l.broken ? (
        <p className="form-error">{l.broken}</p>
      ) : (
        <>
          {l.restingUntil && (
            <p className="muted small">{t("settings.spotifyResting", { time: clock(l.restingUntil) })}</p>
          )}
          <p className="muted small">
            {l.playback ? t("settings.spotifyPlaybackOn") : t("settings.spotifyPlaybackOff")}
          </p>
        </>
      )}
      {l.broken || redo ? (
        <SpotifySetup
          redirectUri={s.redirectUri}
          initial={l.clientId}
          playback={l.playback}
          onConnect={connect}
          busy={act.busy}
          note={act.note}
        />
      ) : (
        act.note
      )}
      <div className="row">
        {redo && (
          <Button kind="btn ghost" type="button" disabled={act.busy} onClick={() => setRedo(false)}>
            {t("common.cancel")}
          </Button>
        )}
        {!l.broken && !redo && (
          <>
            <Button kind="btn" loading={act.busy} onClick={() => sync(s)}>
              {t("settings.importNow")}
            </Button>
            <Button kind="btn ghost" onClick={() => setRedo(true)}>
              {t("settings.changeApp")}
            </Button>
          </>
        )}
        <Button kind="btn ghost" onClick={disconnect}>
          {t("settings.disconnect")}
        </Button>
      </div>
    </>
  );

  let badge = null;
  if (q.data) {
    if (!q.data.enabled) badge = <span className="badge off">{t("settings.badgeDisabled")}</span>;
    else if (q.data.link?.broken) badge = <span className="badge warn">{t("settings.badgeNeedsAttention")}</span>;
    else if (q.data.link && spotifySyncFailed(q.data.link)) {
      badge = <span className="badge warn">{t("settings.spotifySyncIssue")}</span>;
    } else if (q.data.link) badge = <span className="badge">{t("settings.badgeAuthorized")}</span>;
    else badge = <span className="badge off">{t("settings.badgeNotConnected")}</span>;
  }

  return (
    <Service
      id="spotify"
      cardRef={cardRef}
      name="Spotify"
      blurb={t("settings.spotifyBlurb")}
      badge={badge}
      open={!!outcome || hash === "#spotify"}
    >
      <Async q={q}>
        {(d) =>
          !d.enabled ? (
            <p className="muted">{t("settings.spotifyDisabled")}</p>
          ) : (
            <div className="spotify">
              {outcome && !(outcome.ok && d.link?.broken) && (
                <p className={outcome.ok ? "form-ok" : "form-error"}>{t(outcome.text)}</p>
              )}
              {d.link ? (
                linked(d, d.link)
              ) : (
                <SpotifySetup
                  redirectUri={d.redirectUri}
                  initial=""
                  playback={false}
                  onConnect={connect}
                  busy={act.busy}
                  note={act.note}
                />
              )}
            </div>
          )
        }
      </Async>
    </Service>
  );
}

function spotifySyncFailed(link: SpotifyLink): boolean {
  return (link.lastSyncError ?? 0) > (link.lastSyncSuccess ?? 0);
}

type DiscordOn = Extract<DiscordStatus, { enabled: true }>;
type PresenceOn = Extract<PresenceStatus, { enabled: true }>;

const PRESENCE_DETAIL_LABELS: Record<PresenceDetails, MessageKey> = {
  trackArtist: "settings.presenceTrackArtist",
  track: "settings.presenceTrackOnly",
  artist: "settings.presenceArtistOnly",
};
const PRESENCE_LAYOUT_LABELS: Record<PresenceLayout, MessageKey> = {
  stacked: "settings.presenceLayoutStacked",
  inline: "settings.presenceLayoutInline",
};
const PRESENCE_ACTIVITY_LABELS: Record<PresenceActivityType, MessageKey> = {
  listening: "settings.presenceActivityListening",
  playing: "settings.presenceActivityPlaying",
  watching: "settings.presenceActivityWatching",
};

// What /api/discord/presence/callback reports back in ?presence=.
const PRESENCE_OUTCOME: Record<string, { ok: boolean; text: MessageKey }> = {
  connected: { ok: true, text: "settings.presenceConnected" },
  denied: { ok: false, text: "settings.presenceDenied" },
  expired: { ok: false, text: "settings.presenceExpired" },
  failed: { ok: false, text: "settings.presenceFailed" },
  mismatch: { ok: false, text: "settings.presenceMismatch" },
};

function DiscordSettings() {
  const [cardRef, visible] = useVisible<HTMLDivElement>("discord");
  const q = useApi<DiscordStatus>(visible ? "/discord" : null);
  const p = useApi<PresenceStatus>(visible ? "/discord/presence" : null);
  const act = useAction();
  const pact = useAction();
  const [sp, setSp] = useSearchParams();
  const outcome = PRESENCE_OUTCOME[sp.get("presence") ?? ""];

  const toggle = (on: boolean) =>
    act.run(async () => {
      const body: DiscordToggle = { on };
      q.setData(await api<DiscordStatus>("/discord", { body }));
    });

  const togglePresence = (on: boolean) =>
    pact.run(async () => {
      const body: PresenceToggle = { on };
      p.setData(await api<PresenceStatus>("/discord/presence", { body }));
    });

  const savePresence = (body: PresencePreferencesPatch) =>
    pact.run(async () => {
      p.setData(await api<PresenceStatus>("/discord/presence", { method: "PATCH", body }));
    });

  const disconnectPresence = () =>
    pact.run(async () => {
      await api<Ok>("/discord/presence", { method: "DELETE" });
      setSp({}, { replace: true });
      p.reload();
      return t("settings.presenceDisconnected");
    });

  const steps = (d: DiscordOn) => {
    const toggler = (
      <>
        <CheckOption title={t("settings.discordToggle")} checked={d.on} disabled={act.busy} onChange={toggle}>
          {t("settings.discordToggleHint")}
        </CheckOption>
        {d.on && (
          <p className="muted small">
            {d.lastPlayAt ? t("settings.discordLastPlay", { ago: ago(d.lastPlayAt) }) : t("settings.discordNoPlays")}
          </p>
        )}
        {act.note}
      </>
    );
    // a switch left on after unlinking or leaving the server must stay reachable to turn off
    const leftOn = d.on && toggler;
    if (!d.linked)
      return (
        <>
          <p>{t("settings.discordLinkFirst")}</p>
          <div className="row">
            <Button kind="btn" href={oauthStart("discord", "link", "/settings/applications")}>
              {t("settings.linkDiscord")}
            </Button>
          </div>
          {leftOn}
        </>
      );
    if (!d.inServer)
      return (
        <>
          <p>{t("settings.discordJoinFirst")}</p>
          <div className="row">
            <Button kind="btn" href={DISCORD_INVITE}>
              {t("settings.joinDiscord")}
            </Button>
            <Button kind="btn ghost" onClick={q.reload}>
              {t("settings.checkAgain")}
            </Button>
          </div>
          {leftOn}
        </>
      );
    return toggler;
  };

  const presence = (d: PresenceOn) => {
    const note = outcome && <p className={outcome.ok ? "form-ok" : "form-error"}>{t(outcome.text)}</p>;
    if (!d.linked) return note;
    const link = d.link;
    return (
      <div className="form">
        {note}
        {link ? (
          <>
            <p>
              {tx("settings.spotifyConnectedAs", { name: <b>{link.name}</b> })}{" "}
              <span className="muted small">{t("settings.since", { date: date(link.since) })}</span>
            </p>
            {link.broken ? (
              <>
                <p className="form-error">{t("settings.presenceBroken")}</p>
                <div className="row">
                  <Button kind="btn" href="/api/discord/presence/start">
                    {t("settings.presenceConnect")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <CheckOption
                  title={t("settings.presenceToggle")}
                  checked={link.on}
                  disabled={pact.busy}
                  onChange={togglePresence}
                >
                  {t("settings.presenceToggleHint")}
                </CheckOption>
                <label>
                  {t("settings.presenceActivity")}
                  <Select
                    label={t("settings.presenceActivity")}
                    value={link.activityType}
                    disabled={pact.busy}
                    options={PRESENCE_ACTIVITY_TYPES.map((v) => [v, t(PRESENCE_ACTIVITY_LABELS[v])])}
                    onChange={(v) => {
                      const activityType = PRESENCE_ACTIVITY_TYPES.find((option) => option === v);
                      if (activityType) savePresence({ activityType });
                    }}
                  />
                </label>
                <label>
                  {t("settings.presenceDetails")}
                  <Select
                    label={t("settings.presenceDetails")}
                    value={link.details}
                    disabled={pact.busy}
                    options={PRESENCE_DETAILS.map((v) => [v, t(PRESENCE_DETAIL_LABELS[v])])}
                    onChange={(v) => {
                      const details = PRESENCE_DETAILS.find((option) => option === v);
                      if (details) savePresence({ details });
                    }}
                  />
                </label>
                {link.details === "trackArtist" && (
                  <label>
                    {t("settings.presenceLayout")}
                    <Select
                      label={t("settings.presenceLayout")}
                      value={link.layout}
                      disabled={pact.busy}
                      options={PRESENCE_LAYOUTS.map((v) => [v, t(PRESENCE_LAYOUT_LABELS[v])])}
                      onChange={(v) => {
                        const layout = PRESENCE_LAYOUTS.find((option) => option === v);
                        if (layout) savePresence({ layout });
                      }}
                    />
                  </label>
                )}
                <label>
                  {t("settings.presenceImage")}
                  <Select
                    label={t("settings.presenceImage")}
                    value={link.image}
                    disabled={pact.busy}
                    onChange={(v) => {
                      if (v === "album" || v === "logo") savePresence({ image: v });
                    }}
                    options={[
                      ["album", t("settings.presenceImageAlbum")],
                      ["logo", t("settings.presenceImageLogo")],
                    ]}
                  />
                </label>
                <CheckOption
                  title={t("settings.presenceBranding")}
                  checked={link.branding}
                  disabled={pact.busy}
                  onChange={(branding) => savePresence({ branding })}
                >
                  {t("settings.presenceBrandingHint")}
                </CheckOption>
              </>
            )}
            <div className="row">
              <Button kind="btn ghost" disabled={pact.busy} onClick={disconnectPresence}>
                {t("settings.disconnect")}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p>{t("settings.presenceIntro")}</p>
            <div className="row">
              <Button kind="btn" href="/api/discord/presence/start">
                {t("settings.presenceConnect")}
              </Button>
            </div>
          </>
        )}
        {pact.note}
      </div>
    );
  };

  let badge = null;
  if (q.data && p.data) {
    const pd = p.data.enabled ? p.data : null;
    const presenceOn = !!pd?.link && pd.link.on && !pd.link.broken;
    const inboundOn = q.data.enabled && q.data.on && q.data.inServer;
    if (!q.data.enabled && !p.data.enabled) badge = <span className="badge off">{t("settings.badgeDisabled")}</span>;
    else if (pd?.link?.broken) badge = <span className="badge warn">{t("settings.badgeNeedsAttention")}</span>;
    else if (presenceOn || inboundOn) badge = <span className="badge">{t("settings.badgeConnected")}</span>;
    else badge = <span className="badge off">{t("settings.badgeNotConnected")}</span>;
  }

  return (
    <Service cardRef={cardRef} name="Discord" blurb={t("settings.discordBlurb")} badge={badge} open={!!outcome}>
      <Async q={q}>
        {(d) =>
          !d.enabled ? (
            <p className="muted">{t("settings.discordDisabled")}</p>
          ) : (
            <div className="form">
              <p>{t("settings.discordIntro")}</p>
              {steps(d)}
            </div>
          )
        }
      </Async>
      <Async q={p}>{(d) => (d.enabled ? presence(d) : null)}</Async>
    </Service>
  );
}

function Service({
  id,
  cardRef,
  name,
  blurb,
  badge,
  open,
  children,
}: {
  id?: string;
  cardRef?: Ref<HTMLDivElement>;
  name: string;
  blurb: string;
  badge: ReactNode;
  open: boolean;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  return (
    <div id={id} ref={cardRef} className={`card service${shown ? " open" : ""}`}>
      <button type="button" className="service-head" aria-expanded={shown} onClick={() => setShown((v) => !v)}>
        <span className="service-name">
          <b>{name}</b>
          <span className="muted small">{blurb}</span>
        </span>
        {badge}
        <ChevDownIcon />
      </button>
      {shown && <div className="service-body">{children}</div>}
    </div>
  );
}

const EMPTY_APP = { name: "", description: "", callbackUrl: "" };

function ConnectedSession({
  session,
  onRevoke,
}: {
  session: Apps["sessions"][number];
  onRevoke: (key: string) => Promise<void>;
}) {
  const act = useAction();
  const [label, setLabel] = useState<string | null>(null);
  const [savedLabel, setSavedLabel] = useState<string | null>(null);
  const displayLabel = savedLabel ?? session.label;
  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (label === null) return;
    act.run(async () => {
      const { label: saved } = await api<{ label: string }>("/apps/sessions/label", {
        method: "PATCH",
        body: { key: session.key, label },
      });
      setSavedLabel(saved);
      setLabel(null);
    });
  };
  return (
    <li>
      <div className="grow">
        <b>{displayLabel || session.app}</b>
        {displayLabel && <span className="muted small">{session.app}</span>}
        <span className="muted small">
          {session.lastUsedAt
            ? t("settings.sessionDates", { created: date(session.createdAt), used: date(session.lastUsedAt) })
            : t("settings.sessionNeverUsed", { created: date(session.createdAt) })}
        </span>
        {label === null ? (
          <Button type="button" kind="btn ghost small" disabled={act.busy} onClick={() => setLabel(displayLabel ?? "")}>
            {t("settings.editSessionLabel")}
          </Button>
        ) : (
          <form className="form" onSubmit={rename}>
            <label>
              {t("settings.sessionLabel")}
              <Input value={label} maxLength={SESSION_LABEL_MAX} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <div>
              <Button kind="btn small" loading={act.busy}>
                {t("settings.save")}
              </Button>
              <Button type="button" kind="btn ghost small" disabled={act.busy} onClick={() => setLabel(null)}>
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        )}
        {act.note}
      </div>
      <Button
        kind="btn ghost small"
        disabled={label !== null}
        loading={label === null && act.busy}
        onClick={() => act.run(() => onRevoke(session.key))}
      >
        {t("settings.disconnect")}
      </Button>
    </li>
  );
}

const SessionsList = memo(function SessionsList({
  sessions,
  onRevoke,
}: {
  sessions: Apps["sessions"];
  onRevoke: (key: string) => Promise<void>;
}) {
  const rows = useMemo(
    () => sessions.map((s) => <ConnectedSession key={s.key} session={s} onRevoke={onRevoke} />),
    [sessions, onRevoke]
  );
  if (!sessions.length) return <p className="muted">{t("settings.noSessions")}</p>;
  return <ul className="plain connected-apps">{rows}</ul>;
});

const ApiAppsList = memo(function ApiAppsList({
  items,
  adding,
  onDelete,
  onCreated,
  onAddingChange,
}: {
  items: ApiApp[];
  adding: boolean;
  onDelete: (app: ApiApp) => void;
  onCreated: () => void;
  onAddingChange: (open: boolean) => void;
}) {
  const rows = useMemo(
    () =>
      items.map((a) => (
        <li key={a.id}>
          <details className="api-app">
            <summary>
              <ChevronIcon />
              <b>{a.name}</b>
              <span className="muted small">{a.apiKey.slice(0, 8)}…</span>
            </summary>
            {a.description && <p className="muted small">{a.description}</p>}
            <dl className="keys">
              <dt>{t("settings.apiKey")}</dt>
              <dd>
                <code>{a.apiKey}</code>
              </dd>
              <dt>{t("settings.sharedSecret")}</dt>
              <dd>
                <code>{a.secret}</code>
              </dd>
              <dt>{t("settings.callbackUrl")}</dt>
              <dd>
                <CallbackField app={a} onSaved={onCreated} />
              </dd>
            </dl>
            <Button kind="link small" onClick={() => onDelete(a)}>
              {t("settings.deleteApiAccount")}
            </Button>
          </details>
        </li>
      )),
    [items, onDelete, onCreated]
  );
  return (
    <>
      {!items.length && <p className="muted">{t("settings.noApiAccounts")}</p>}
      <ul className="plain api-apps">
        {rows}
        <li>
          <details className="api-app" onToggle={(e) => onAddingChange(e.currentTarget.open)}>
            <summary>
              <ChevronIcon />
              <b>{t("settings.newApiAccount")}</b>
            </summary>
            {adding && (
              <Suspense fallback={<Spinner />}>
                <NewApp onCreated={onCreated} />
              </Suspense>
            )}
          </details>
        </li>
      </ul>
    </>
  );
});

export function AppSettings() {
  const [params] = useSearchParams();
  const [appsRef, visible] = useVisible<HTMLElement>("apps");
  const q = useApi<Apps>(visible ? "/apps" : null);
  const c = useConfirm();
  const [adding, setAdding] = useState(false);
  const reload = useRef(q.reload);

  useEffect(() => {
    reload.current = q.reload;
  });

  const reloadNow = useCallback(() => reload.current(), []);

  const revoke = useCallback(
    (key: string) => api<AppOk>("/apps/revoke", { body: { key } }).then(reloadNow),
    [reloadNow]
  );

  const askDelete = useCallback(
    (a: ApiApp) =>
      c.ask({
        title: t("settings.deleteAppConfirmTitle", { name: a.name }),
        body: t("settings.deleteAppConfirmBody"),
        action: t("settings.delete"),
        danger: true,
        run: () => api<AppOk>(`/apps/${a.id}`, { method: "DELETE" }).then(reloadNow),
      }),
    [c.ask, reloadNow]
  );

  return (
    <>
      {c.dialog}
      {params.get("from") === "onboarding" && (
        <p>
          <Link to="/welcome?step=connect">{t("onboarding.connectTitle")}</Link>
        </p>
      )}
      <Section title={t("settings.streamingServices")}>
        <div className="services">
          <MusicServerSettings />
          <SpotifySettings />
          <DiscordSettings />
        </div>
      </Section>
      <Section title={t("settings.connectedApplications")} sectionRef={appsRef}>
        <div id="scrobblers" className="connect-card">
          <p>{t("settings.customServerIntro")}</p>
          <div className="connect-method">
            <CopyField label={t("settings.lastfmServerUrl")} value={`${window.location.origin}/2.0/`} />
            <span className="muted small">{t("settings.lastfmServerHint")}</span>
          </div>
          <div className="connect-method">
            <CopyField label={t("settings.listenbrainzServerUrl")} value={window.location.origin} />
            <span className="muted small">{t("settings.listenbrainzServerHint")}</span>
          </div>
          <Suspense fallback={<Spinner />}>
            <NewToken onCreated={q.reload} />
          </Suspense>
          <Link className="connect-more" to="/help#pano-scrobbler">
            {t("settings.setupDetails")} <Arrow />
          </Link>
          <Relay onCreated={q.reload} />
        </div>
        <Async q={q}>
          {(d) => (
            <>
              {d.sessions.length > 0 && <p className="muted small">{t("settings.appAuthorizationNote")}</p>}
              <SessionsList sessions={d.sessions} onRevoke={revoke} />
            </>
          )}
        </Async>
      </Section>
      <Section title={t("settings.apiAccounts")} more="/developers" moreLabel={t("settings.apiDocs")}>
        <Async q={q}>
          {(d) => (
            <ApiAppsList
              items={d.items}
              adding={adding}
              onDelete={askDelete}
              onCreated={reloadNow}
              onAddingChange={setAdding}
            />
          )}
        </Async>
      </Section>
    </>
  );
}

function NewToken({ onCreated }: { onCreated: () => void }) {
  const act = useAction();
  const robot = useTurnstile("listentoken");
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");

  const create = () =>
    act.run(async () => {
      const turnstile = await robot.check();
      setToken((await api<ListenToken>("/apps/listen-token", { body: { turnstile, label } })).token);
      onCreated();
    });

  if (token) {
    return (
      <div className="token-reveal">
        <CopyField label={t("settings.yourToken")} value={token} />
        <p>{t("settings.tokenOnce")}</p>
      </div>
    );
  }
  return (
    <div className="new-token">
      <TokenLabel value={label} onChange={setLabel} />
      {robot.view}
      {act.note}
      <Button kind="btn small" loading={act.busy} onClick={create}>
        {t("settings.createListenToken")}
      </Button>
    </div>
  );
}

function Relay({ onCreated }: { onCreated: () => void }) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="relay"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true);
      }}
    >
      <summary>
        {t("settings.relayTitle")}
        <ChevDownIcon />
      </summary>
      <p>{t("settings.relayIntro")}</p>
      <p className="muted small">{t("settings.relayPrivacy")}</p>
      <p>{t("settings.relayListenBrainzIntro")}</p>
      <p className="muted small">{t("settings.relayListenBrainzPrivacy")}</p>
      {opened && (
        <>
          <Suspense fallback={<Spinner />}>
            <RelayLink onCreated={onCreated} />
          </Suspense>
          <Suspense fallback={<Spinner />}>
            <RelayDeliveryStatus />
          </Suspense>
        </>
      )}
    </details>
  );
}

function RelayDeliveryStatus() {
  const q = useApi<RelayDelivery>("/apps/relay-delivery");
  return (
    <Section title={t("settings.relayDeliveryTitle")} sub>
      <p className="muted small">{t("settings.relayDeliveryHint")}</p>
      <Async q={q}>
        {(status) => (
          <dl className="keys">
            <dt>{t("settings.relayDeliveryQueued")}</dt>
            <dd>{num(status.queued)}</dd>
            <dt>{t("settings.relayDeliveryRetrying")}</dt>
            <dd>{num(status.retrying)}</dd>
            <dt>{t("settings.relayDeliveryQuarantined")}</dt>
            <dd>{num(status.quarantined)}</dd>
          </dl>
        )}
      </Async>
      <Button kind="btn ghost small" disabled={q.loading} onClick={q.reload}>
        {t("settings.relayDeliveryRefresh")}
      </Button>
    </Section>
  );
}

function RelayLink({ onCreated }: { onCreated: () => void }) {
  const act = useAction();
  const robot = useTurnstile("listentoken");
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");

  const create = () =>
    act.run(async () => {
      const turnstile = await robot.check();
      const { token } = await api<ListenToken>("/apps/relay-token", { body: { turnstile, label } });
      setToken(token);
      onCreated();
    });

  if (token) {
    const base = `${window.location.origin}/relay/${token}`;
    return (
      <div className="token-reveal">
        <CopyField label={t("settings.lastfmRelayUrl")} value={`${base}/2.0/`} />
        <CopyField label={t("settings.listenbrainzRelayUrl")} value={`${base}/1/`} />
        <p>{t("settings.tokenOnce")}</p>
        <p className="muted small">{t("settings.relayHistoryNote")}</p>
      </div>
    );
  }
  return (
    <div className="new-token">
      <TokenLabel value={label} onChange={setLabel} />
      {robot.view}
      {act.note}
      <Button kind="btn small" loading={act.busy} onClick={create}>
        {t("settings.createRelayLink")}
      </Button>
    </div>
  );
}

function TokenLabel({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label>
      {t("settings.sessionLabelOptional")}
      <Input value={value} maxLength={SESSION_LABEL_MAX} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function NewApp({ onCreated }: { onCreated: () => void }) {
  const [f, setF] = useState(EMPTY_APP);
  const act = useAction();
  const robot = useTurnstile("apiapp");

  const create = (e: FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      const turnstile = await robot.check();
      await api<AppOk>("/apps", { body: { ...f, turnstile } });
      setF(EMPTY_APP);
      onCreated();
      return t("settings.apiAccountCreated");
    });
  };

  return (
    <form className="form new-app" onSubmit={create}>
      <label>
        {t("settings.applicationName")}
        <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={60} />
      </label>
      <label>
        {t("settings.descriptionOptional")}
        <Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={300} />
      </label>
      <label>
        {t("settings.callbackUrlOptional")}
        <Input
          value={f.callbackUrl}
          onChange={(e) => setF({ ...f, callbackUrl: e.target.value })}
          maxLength={500}
          placeholder="https://example.com/callback"
        />
      </label>
      <p className="muted small">{tx("settings.callbackHint", { param: <code>?token=</code> })}</p>
      {robot.view}
      {act.note}
      <Button kind="btn" loading={act.busy}>
        {t("settings.createApiAccount")}
      </Button>
    </form>
  );
}

function CallbackField({ app, onSaved }: { app: ApiApp; onSaved: () => void }) {
  const saved = app.callbackUrl;
  const [v, setV] = useState(saved);
  const act = useAction();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      await api<AppOk>(`/apps/${app.id}`, { method: "PATCH", body: { callbackUrl: v.trim() } });
      onSaved();
      return t("settings.saved");
    });
  };

  return (
    <form className="callback-field" onSubmit={submit}>
      <Input
        value={v}
        onChange={(e) => setV(e.target.value)}
        maxLength={500}
        placeholder={t("settings.none")}
        aria-label={t("settings.callbackUrl")}
      />
      {v.trim() !== saved && (
        <Button kind="btn small" loading={act.busy}>
          {t("settings.save")}
        </Button>
      )}
      {act.note}
    </form>
  );
}
