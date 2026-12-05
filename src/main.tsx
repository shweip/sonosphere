import { CloseIcon, RightIcon, SearchIcon, MoreIcon, Spinner } from "./icons";
import { registerPwa } from "./pwa";
import { showDmBrowserNotification } from "./browser-notifications";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ErrorInfo,
  type FocusEvent,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Theme } from "@astryxdesign/core/theme";
import { LinkProvider } from "@astryxdesign/core/Link";
import { Button as AButton } from "@astryxdesign/core/Button";
import { sonosphereTheme } from "./themes/sonosphere/sonosphere.js";
import { applyTheme, usePageTheme } from "./theme";
import { ThemeToggle } from "./ui/theme-toggle";
import { LanguageMenu } from "./ui/language-picker";
import { Hud } from "./ui/hud";
import { loadLocale, loadNamespaces, t } from "./i18n";
import type { FeatureNamespace } from "../shared/i18n/client";
import { Button, isServerLink, RouteLink } from "./kit";
import { createRoot } from "react-dom/client";
import { PageMetadata } from "./page-metadata";
import { isSettingsTab, settingsTabs } from "./pages/settings/tabs";
import { setUnreadViewer, updateUnreadCounts, useUnread } from "./unread";
import { captureEarlyErrors, captureRenderError, scheduleReporting } from "./reporting";
import { isFailedBuildLink, isStaleBuild, recoverAsset } from "./asset-recovery";
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  createRoutesFromElements,
  useLocation,
  useNavigate,
  useParams,
  useRoutes,
} from "react-router-dom";
import {
  clock,
  api,
  AuthContext,
  dec,
  invalidateAll,
  liveConnect,
  canPrefetch,
  cancelPrefetch,
  prefetch,
  qs,
  refreshListening,
  useAuth,
  useLive,
  useSelfNowPlaying,
  userUrl,
  type Me,
} from "./lib";
import type { MeResponse, ShellSession } from "../shared/auth";
import { DISCORD_INVITE } from "../shared/discord";
import { reportStart, reportType } from "../shared/listening";
import { logger } from "../shared/log";
import { applyDmEvent } from "./dm";
import { PlayerProvider } from "./player";
import { Art, Empty, Logo } from "./ui/base";
import { NotFound } from "./pages/notfound";
import { Private } from "./pages/private";
import { ImpersonationBanner, OrbitBanner, SiteBanner, VerifyBanner } from "./banner";

const log = logger("main");
let sessionRefreshFailed = false;
function translatedPage<T>(load: () => Promise<T>, ...namespaces: FeatureNamespace[]) {
  return () => Promise.all([load(), loadNamespaces(...namespaces)]).then(([module]) => module);
}
const modules = {
  home: translatedPage(
    () => Promise.all([import("./pages/music/home"), import("./pages/music/home-hero")]).then(([home]) => home),
    "music",
    "events"
  ),
  artist: translatedPage(() => import("./pages/music/artist"), "music", "events", "messages"),
  album: translatedPage(() => import("./pages/music/album"), "music", "messages"),
  track: translatedPage(() => import("./pages/music/track"), "music", "messages"),
  charts: translatedPage(() => import("./pages/music/charts"), "music", "events"),
  leaderboards: translatedPage(() => import("./pages/music/leaderboard"), "music"),
  chartMaker: translatedPage(() => import("./pages/music/chart-maker"), "music"),
  search: translatedPage(() => import("./pages/music/search"), "music", "events"),
  tag: translatedPage(() => import("./pages/music/tag"), "music", "messages"),
  user: translatedPage(
    () => import("./pages/user/index"),
    "user",
    "music",
    "events",
    "playlists",
    "settings",
    "messages"
  ),
  messages: translatedPage(() => import("./pages/messages"), "messages", "settings", "auth"),
  events: translatedPage(() => import("./pages/events"), "events", "settings"),
  event: translatedPage(() => import("./pages/event-detail"), "events", "music", "messages"),
  eventAdd: translatedPage(() => import("./pages/event-add"), "events"),
  eventEdit: translatedPage(() => import("./pages/event-edit"), "events"),
  playlist: translatedPage(() => import("./pages/playlist"), "music", "messages", "playlists"),
  auth: translatedPage(() => import("./pages/auth"), "auth", "settings"),
  settings: translatedPage(() => import("./pages/settings"), "settings", "onboarding", "auth", "music"),
  inbox: translatedPage(() => import("./pages/inbox"), "messages"),
  recommended: translatedPage(() => import("./pages/recommended"), "music", "events"),
  importPage: translatedPage(() => import("./pages/import"), "player"),
  scrobble: translatedPage(() => import("./pages/scrobble"), "player"),
  connect: translatedPage(() => import("./pages/connect"), "auth", "settings"),
  onboarding: translatedPage(() => import("./pages/onboarding"), "onboarding", "player", "settings", "music"),
  invites: translatedPage(() => import("./pages/invites"), "auth", "settings"),
  changelog: translatedPage(() => import("./pages/changelog"), "dev", "music"),
  recovery: translatedPage(() => import("./pages/account-recovery"), "auth", "settings"),
  verify: translatedPage(() => import("./pages/verify"), "auth", "settings"),
  terms: () => import("./pages/terms"),
  privacy: () => import("./pages/privacy"),
  help: translatedPage(() => import("./pages/help"), "dev"),
  developers: translatedPage(() => import("./pages/developers"), "dev"),
  guidelines: () => import("./pages/guidelines"),
  admin: translatedPage(() => import("./admin/index"), "music", "events", "messages", "settings"),
  orbit: translatedPage(() => import("./pages/orbit/index"), "user"),
};

const Home = lazy(() => modules.home().then((m) => ({ default: m.Home })));
const ArtistPage = lazy(() => modules.artist().then((m) => ({ default: m.ArtistPage })));
const AlbumPage = lazy(() => modules.album().then((m) => ({ default: m.AlbumPage })));
const TrackPage = lazy(() => modules.track().then((m) => ({ default: m.TrackPage })));
const Charts = lazy(() => modules.charts().then((m) => ({ default: m.Charts })));
const LeaderboardsPage = lazy(() => modules.leaderboards().then((m) => ({ default: m.LeaderboardsPage })));
const ChartMaker = lazy(() => modules.chartMaker().then((m) => ({ default: m.ChartMaker })));
const SearchPage = lazy(() => modules.search().then((m) => ({ default: m.SearchPage })));
const TagPage = lazy(() => modules.tag().then((m) => ({ default: m.TagPage })));
const UserPage = lazy(() => modules.user().then((m) => ({ default: m.UserPage })));
const MessagesPage = lazy(() => modules.messages().then((m) => ({ default: m.MessagesPage })));
const EventsPage = lazy(() => modules.events().then((m) => ({ default: m.EventsPage })));
const EventPage = lazy(() => modules.event().then((m) => ({ default: m.EventPage })));
const EventAdd = lazy(() => modules.eventAdd().then((m) => ({ default: m.EventAdd })));
const EventEdit = lazy(() => modules.eventEdit().then((m) => ({ default: m.EventEdit })));
const PlaylistPage = lazy(() => modules.playlist().then((m) => ({ default: m.PlaylistPage })));
const AuthPage = lazy(() => modules.auth().then((m) => ({ default: m.AuthPage })));
const OAuthJoinPage = lazy(() => modules.auth().then((m) => ({ default: m.OAuthJoinPage })));
const ForgotPage = lazy(() => modules.recovery().then((m) => ({ default: m.ForgotPage })));
const ResetPage = lazy(() => modules.recovery().then((m) => ({ default: m.ResetPage })));
const VerifyPage = lazy(() => modules.verify().then((m) => ({ default: m.VerifyPage })));
const Settings = lazy(() => modules.settings().then((m) => ({ default: m.Settings })));
const Inbox = lazy(() => modules.inbox().then((m) => ({ default: m.Inbox })));
const Recommended = lazy(() => modules.recommended().then((m) => ({ default: m.Recommended })));
const ImportPage = lazy(() => modules.importPage().then((m) => ({ default: m.ImportPage })));
const ScrobblePage = lazy(() => modules.scrobble().then((m) => ({ default: m.ScrobblePage })));
const Connect = lazy(() => modules.connect().then((m) => ({ default: m.Connect })));
const Onboarding = lazy(() => modules.onboarding().then((m) => ({ default: m.Onboarding })));
const Invites = lazy(() => modules.invites().then((m) => ({ default: m.Invites })));
const InviteLanding = lazy(() => modules.invites().then((m) => ({ default: m.InviteLanding })));
const Changelog = lazy(() => modules.changelog().then((m) => ({ default: m.Changelog })));
const Terms = lazy(modules.terms);
const PrivacyPolicy = lazy(modules.privacy);
const Help = lazy(() => modules.help().then((m) => ({ default: m.Help })));
const Developers = lazy(() => modules.developers().then((m) => ({ default: m.Developers })));
const Guidelines = lazy(modules.guidelines);
const FullOrbit = lazy(() => modules.orbit().then((m) => ({ default: m.FullOrbit })));

const loadAccountMenu = () => import("./ui/account-menu");
const warmAccountMenu = () => void loadAccountMenu();
const AccountMenu = lazy(loadAccountMenu);
const AdminPage = lazy(() => modules.admin().then(async (m) => (await m.ready, m)));

function HeaderAnnouncement() {
  const { pathname } = useLocation();
  const { me } = useAuth();
  return me || !/^\/+$/u.test(pathname) ? <SiteBanner /> : null;
}

function Header() {
  const { me } = useAuth();
  const { unread, dm } = useUnread(me);
  const nav = useNavigate();
  const loc = useLocation();
  const [term, setTerm] = useState("");
  const [open, setOpen] = useState(false);
  const [menuWanted, setMenuWanted] = useState(false);

  const close = () => {
    setTerm("");
    setOpen(false);
  };
  useEffect(close, [loc.pathname, loc.search]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    if (term.trim()) nav(`/search?q=${encodeURIComponent(term.trim())}`);
  };
  const closeOnBlur = (e: FocusEvent<HTMLFormElement>) => {
    if (!term && !e.currentTarget.contains(e.relatedTarget as Node)) close();
  };

  if (open)
    return (
      <header className="site-header bg-site-bar">
        <form
          className={`wrap ${searchForm}`}
          onSubmit={search}
          role="search"
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
          }}
          onBlur={closeOnBlur}
        >
          <input
            autoFocus
            className={searchInput}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder={t("common.searchMusicPlaceholder")}
            aria-label={t("common.searchMusic")}
          />
          <button
            type="button"
            className={`${searchButton} ${searchClose}`}
            aria-label={t("common.closeSearch")}
            onClick={close}
          >
            <CloseIcon />
          </button>
          <button type="submit" className={`${searchButton} ${searchGo}`} aria-label={t("common.search")}>
            <SearchIcon />
          </button>
        </form>
      </header>
    );

  const badge = unread + dm.unread + dm.requests;
  const menuButton = me && {
    label: t("common.userMenu", { name: me.username }),
    variant: "ghost" as const,
    className: menuToggle,
    children: (
      <>
        <NavAvatar me={me} />
        {badge > 0 && <b className="dot">{badge}</b>}
      </>
    ),
  };

  return (
    <header className="site-header bg-site-bar">
      <div className="wrap">
        <Link to="/" className="logo" aria-label={t("common.homeLink")}>
          <Logo />
        </Link>
        <nav className="site-nav" aria-label={t("common.mainNav")}>
          <Button kind={navSearch} type="button" aria-label={t("common.search")} onClick={() => setOpen(true)}>
            <SearchIcon />
          </Button>
          <NavLink to="/" end>
            {t("common.navHome")}
          </NavLink>
          <NavLink to="/charts">{t("common.navCharts")}</NavLink>
          <NavLink to="/events">{t("common.navEvents")}</NavLink>
          {me && menuButton ? (
            menuWanted ? (
              <Suspense fallback={<AButton {...menuButton} type="button" />}>
                <AccountMenu viewer={me} button={menuButton} initiallyOpen />
              </Suspense>
            ) : (
              <span className="contents" onPointerEnter={warmAccountMenu} onFocus={warmAccountMenu}>
                <AButton {...menuButton} type="button" aria-haspopup="menu" onClick={() => setMenuWanted(true)} />
              </span>
            )
          ) : (
            <>
              <GuestNavMore />
              <NavLink to="/login">{t("common.logIn")}</NavLink>
              <Link to="/join" className="join">
                {t("common.join")}
              </Link>
            </>
          )}
        </nav>
      </div>
    </header>
  );
}

const searchForm = "flex items-center gap-0 h-[var(--site-header-height)]";
const searchInput =
  "flex-1 min-w-0 h-[38px] bg-site-card text-site-ink border-none outline-none [font-family:inherit] " +
  "[line-height:inherit] text-[16px] font-normal px-3.5 max-[700px]:px-3 [box-shadow:inset_0_1px_3px_rgba(23,21,15,.22)] " +
  "placeholder:text-site-muted focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-site-sun";
const searchButton = "flex-none grid place-items-center h-[38px] border-none cursor-pointer [&_svg]:size-[18px]";
const searchClose =
  "order-3 w-10 ms-1.5 bg-transparent text-white opacity-80 hover:opacity-100 focus-visible:opacity-100";
const searchGo = "order-2 w-11 bg-site-sun text-site-on-sun hover:bg-site-sun-dark focus-visible:bg-site-sun-dark";

const navSearch =
  "inline-flex items-center justify-center size-10 p-0 text-white text-[19px] rounded-[50%] hover:bg-site-bar-hover";
function GuestNavMore() {
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <div
      className="guest-more"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) close();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        close();
        toggle.current?.focus();
      }}
    >
      <button
        ref={toggle}
        type="button"
        className="guest-more-toggle"
        aria-expanded={open}
        aria-controls={id}
        aria-label={t("common.moreNavigation")}
        onClick={() => setOpen(!open)}
      >
        <MoreIcon />
      </button>
      {open && (
        <ul id={id} className="guest-more-list">
          <li>
            <NavLink to="/charts" onClick={close}>
              {t("common.navCharts")}
            </NavLink>
          </li>
          <li>
            <NavLink to="/events" onClick={close}>
              {t("common.navEvents")}
            </NavLink>
          </li>
        </ul>
      )}
    </div>
  );
}

function NavAvatar({ me }: { me: Me }) {
  const playing = useSelfNowPlaying(me.id);
  return (
    <span className="nav-avatar" data-now-playing={playing ? "on" : "off"}>
      <span className="avatar" style={{ width: 30, height: 30 }}>
        <Art image={me.image} kind="user" loading="eager" />
      </span>
    </span>
  );
}

const menuToggle =
  "menu-toggle flex items-center gap-2 size-[38px] min-w-0 p-0 ms-1.5 rounded-[50%] border-none bg-transparent " +
  "text-white hover:bg-site-bar-hover aria-expanded:bg-site-bar-hover " +
  "focus-visible:outline-none focus-visible:bg-[rgba(255,255,255,.12)]";

type LinkColumn = [string, [string, string][]];

function Footer() {
  const { me } = useAuth();
  const u = me ? userUrl(me.username) : "";
  const yourMusic: LinkColumn = me
    ? [
        t("common.footerYourMusic"),
        [
          [t("common.profile"), u],
          [t("common.library"), `${u}/library`],
          [t("common.listeningReport"), `${u}/listening-report`],
          [t("common.lovedTracks"), `${u}/loved`],
          [t("common.recommended"), "/recommended"],
        ],
      ]
    : [
        t("common.footerGetStarted"),
        [
          [t("common.joinFree"), "/join"],
          [t("common.logIn"), "/login"],
          [t("common.search"), "/search"],
        ],
      ];
  const account: LinkColumn[] = me
    ? [
        [
          t("common.footerAccount"),
          [
            [t("common.messages"), "/messages"],
            [t("common.inbox"), "/inbox"],
            [t("common.settings"), "/settings"],
            [t("common.privacy"), "/settings/privacy"],
            [t("common.yourData"), "/settings/data"],
          ],
        ],
      ]
    : [];
  const cols: LinkColumn[] = [
    [
      t("common.footerMusic"),
      [
        [t("common.charts"), "/charts"],
        [t("common.topTracks"), "/charts?kind=tracks"],
        [t("common.topArtists"), "/charts?kind=artists"],
        [t("common.topAlbums"), "/charts?kind=albums"],
        [t("common.topTags"), "/charts?kind=tags"],
        [t("common.leaderboards"), "/leaderboards"],
        [t("common.events"), "/events"],
      ],
    ],
    yourMusic,
    [
      t("common.footerScrobbling"),
      [
        [t("common.scrobblingHelp"), "/help"],
        [t("common.scrobbleManually"), "/scrobble"],
        [t("common.connectPlayer"), "/settings/applications"],
        [t("common.importHistory"), "/import"],
        [t("common.exportHistory"), "/settings/data"],
      ],
    ],
    [
      t("common.footerDevelopers"),
      [
        [t("common.apiDocs"), "/developers"],
        [t("common.changelog"), "/changelog"],
        [t("common.apiKeys"), "/settings/applications"],
        [t("common.github"), "https://github.com/sonosphere-fm/sonosphere"],
      ],
    ],
    [
      t("common.footerCommunity"),
      [
        [t("common.joinDiscord"), DISCORD_INVITE],
        [t("user.invitesTitle"), "/invites"],
        [t("common.guidelines"), "/guidelines"],
      ],
    ],
    ...account,
  ];
  return (
    <footer className="bg-site-bar text-white pb-8 text-[14px] [border-top:0] [&_:focus-visible]:outline-site-sun">
      <div className={`wrap ${masthead}`}>
        <Link to="/" className={`logo ${mastheadLogo}`} aria-label={t("common.homeLink")}>
          <Logo />
        </Link>
        <Link className={cta} to={me ? `${u}/library` : "/join"}>
          {me ? t("common.yourLibrary") : t("common.joinSonosphere")} <RightIcon />
        </Link>
      </div>
      <div className={`wrap ${footerCols}`}>
        {cols.map(([title, links]) => (
          <nav key={title} aria-label={title}>
            <h2 className="font-site text-site-sun text-[11px] font-semibold tracking-[.08em] uppercase m-0 mb-2">
              {title}
            </h2>
            <ul className="list-none m-0 p-0 grid gap-0.5 max-[600px]:gap-0">
              {links.map(([label, to]) => (
                <li key={to}>
                  <RouteLink className={colLink} href={to}>
                    {label}
                  </RouteLink>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="border-t border-t-[#fff5] text-[#8a8a8a] text-[12px]">
        <div className={`wrap ${footerBase}`}>
          <span className="inline-flex items-center gap-3 max-[720px]:justify-center">
            <ThemeToggle />
            <LanguageMenu />
          </span>
          <span className="text-white">
            © {new Date().getFullYear()} Sonosphere
            {footerRelease && footerRelease !== "unknown" && (
              <span title={footerRelease}> · {footerRelease.slice(0, 8)}</span>
            )}
          </span>
          <span className={legalLinks}>
            <Link className={legalLink} to="/terms">
              {t("common.terms")}
            </Link>
            <Link className={legalLink} to="/privacy">
              {t("common.privacy")}
            </Link>
            <Link className={legalLink} to="/guidelines">
              {t("common.guidelines")}
            </Link>
            <a className={legalLink} href="mailto:support@sonosphere.fm">
              {t("common.contact")}
            </a>
          </span>
        </div>
      </div>
    </footer>
  );
}

const masthead =
  "flex flex-wrap items-center justify-between gap-x-8 gap-y-5 max-[720px]:gap-[15px] " +
  "pt-[clamp(32px,5vw,67px)] pb-[26px] border-b border-b-[#fff5]";
const mastheadLogo = "text-site-sun hover:text-white hover:underline [&_.wordmark]:text-[clamp(2.25rem,6vw,5.25rem)]";
const cta =
  "min-h-[42px] inline-flex items-center gap-3 px-3 py-2 text-site-on-sun bg-site-sun font-[750] hover:bg-white";
const footerCols =
  "grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-8 pt-9 pb-8 " +
  "max-[900px]:grid-cols-[repeat(auto-fit,minmax(128px,1fr))] max-[900px]:gap-x-5 max-[900px]:gap-y-6 " +
  "max-[600px]:gap-5 max-[600px]:pt-7 max-[600px]:pb-5";
const colLink = "inline-flex min-h-6 min-w-6 items-center text-white hover:underline max-[600px]:py-1.5";
const footerRelease = process.env.NODE_ENV === "production" ? process.env.SENTRY_RELEASE : undefined;
const footerBase =
  "grid grid-cols-[1fr_auto_1fr] flex-wrap items-center gap-x-5 gap-y-2.5 py-5 " +
  "max-[720px]:grid-cols-1 max-[720px]:justify-items-center";
const legalLinks =
  "flex flex-wrap gap-x-[17px] gap-y-1.5 justify-self-end max-[720px]:justify-self-center max-[720px]:justify-center";
const legalLink = "text-white hover:underline";

function ScrollTop() {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (!hash) {
      window.scrollTo(0, 0);
      return;
    }
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch (e) {
      log.debug("could not decode hash", { hash, error: e });
    }
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scroll = () => {
      const target = document.getElementById(id);
      if (target) {
        target.scrollIntoView();
        return;
      }
      if (++tries < 20) timer = setTimeout(scroll, 50);
    };
    scroll();
    return () => clearTimeout(timer);
  }, [pathname, hash]);
  return null;
}

function safeDec(x: string) {
  try {
    return dec(x);
  } catch (e) {
    log.debug("could not decode path segment", { value: x, error: e });
    return x;
  }
}

/** The first API request a page makes, so it can be prefetched on hover. */
function apiFor(pathname: string): string | null {
  const p = pathname.split("/").filter(Boolean);
  if (!p.length) return "/home";
  if (p[0] === "music" && p[1]) {
    if (p[2] === "_" && p[3]) return `/track${qs({ artist: safeDec(p[1]), track: safeDec(p[3]) })}`;
    if (p[2] && !p[2].startsWith("+")) return `/album${qs({ artist: safeDec(p[1]), album: safeDec(p[2]) })}`;
    return `/artist${qs({ name: safeDec(p[1]) })}`;
  }
  if (p[0] === "tag" && p[1]) return `/tag${qs({ name: safeDec(p[1]) })}`;
  if (p[0] === "user" && p[1]) return `/user${qs({ name: safeDec(p[1]), core: 1 })}`;
  if ((p[0] === "event" || p[0] === "playlist") && p[1]) return `/${p[0]}/${p[1]}`;
  return null;
}

const routeEntries: Record<string, string> = {
  charts: "music/charts",
  leaderboards: "music/leaderboard",
  music: "music/charts",
  search: "music/search",
  tag: "music/tag",
  user: "user/index",
  events: "events",
  event: "event-detail",
  playlist: "playlist",
  login: "auth",
  join: "auth",
  forgot: "account-recovery",
  reset: "account-recovery",
  verify: "verify",
  settings: "settings",
  inbox: "inbox",
  messages: "messages",
  recommended: "recommended",
  import: "import",
  scrobble: "scrobble",
  connect: "connect",
  welcome: "onboarding",
  invites: "invites",
  invite: "invites",
  changelog: "changelog",
  terms: "terms",
  privacy: "privacy",
  help: "help",
  developers: "developers",
  guidelines: "guidelines",
};

function routeEntryFor(pathname: string) {
  const p = pathname.split("/").filter(Boolean);
  if (!p.length) return "music/home";
  if (p[0] === "charts" && p[1] === "maker") return "music/chart-maker";
  if (p[0] === "events" && p[1] === "add") return "event-add";
  if (p[0] === "event" && p[1] && p[2] === "edit") return "event-edit";
  if (p[0] === "user" && p[2] === "full-orbit") return "orbit";
  if (p[0] === "music" && p[1]) {
    if (p[2] === "_" && p[3]) return "music/track";
    return p[2] && !p[2].startsWith("+") ? "music/album" : "music/artist";
  }
  return Object.hasOwn(routeEntries, p[0]) ? routeEntries[p[0]] : undefined;
}

function chunkFor(pathname: string) {
  const entry = routeEntryFor(pathname);
  const routes: Record<string, () => Promise<unknown>> = {
    "music/home": modules.home,
    "music/artist": modules.artist,
    "music/album": modules.album,
    "music/track": modules.track,
    "music/charts": modules.charts,
    "music/leaderboard": modules.leaderboards,
    "music/chart-maker": modules.chartMaker,
    "music/search": modules.search,
    "music/tag": modules.tag,
    "user/index": modules.user,
    messages: modules.messages,
    events: modules.events,
    "event-detail": modules.event,
    "event-add": modules.eventAdd,
    "event-edit": modules.eventEdit,
    playlist: modules.playlist,
    auth: modules.auth,
    "account-recovery": modules.recovery,
    verify: modules.verify,
    settings: modules.settings,
    inbox: modules.inbox,
    recommended: modules.recommended,
    import: modules.importPage,
    scrobble: modules.scrobble,
    connect: modules.connect,
    onboarding: modules.onboarding,
    invites: modules.invites,
    changelog: modules.changelog,
    terms: modules.terms,
    privacy: modules.privacy,
    help: modules.help,
    developers: modules.developers,
    guidelines: modules.guidelines,
    orbit: modules.orbit,
  };
  return entry ? routes[entry] : undefined;
}

let routeAssets: Promise<Record<string, string[]> | null> | undefined;
const hinted = new Set<string>();

function prefetchRouteAssets(pathname: string) {
  if (process.env.NODE_ENV !== "production") return;
  const entry = routeEntryFor(pathname);
  if (!entry) return;
  routeAssets ??= fetch("/route-assets.json", { priority: "low" })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  void routeAssets.then((manifest) => {
    if (!manifest || !Object.hasOwn(manifest, entry)) return;
    for (const path of manifest[entry]) {
      if (hinted.has(path)) continue;
      hinted.add(path);
      const link = document.createElement("link");
      link.rel = "prefetch";
      link.href = path;
      link.crossOrigin = "anonymous";
      document.head.append(link);
    }
  });
}

// Keys must match the ones the tabs in src/pages/user/ build; a mismatch only costs a wasted request.
function userTabApi(p: string[], sp: URLSearchParams, name: string): string[] {
  const page = Number(sp.get("page")) || 1;
  const period = sp.get("period");
  switch (p[2]) {
    case "full-orbit": {
      const offset = p[3] ? new Date().getFullYear() - Number(p[3]) : 0;
      return [
        `/user/report${qs({ name, type: "year", offset, ...clock() })}`,
        `/user/stats${qs({ name, offset, ...clock() })}`,
      ];
    }
    case "library": {
      if (p[3] === "music" || sp.get("from") || sp.get("to")) return [];
      const params = { name, page, limit: 50, period: period || "overall" };
      if (!p[3] || p[3] === "scrobbles") return [`/user/recent${qs(params)}`];
      return [`/user/top${qs({ ...params, kind: p[3] })}`];
    }
    case "listening-report": {
      if (p[3] === "compare") return [];
      if (p[3] === "stats" || p[3] === "blasts") {
        return [`/user/${p[3]}${qs({ name, offset: Number(sp.get("offset") || 0), ...clock() })}`];
      }
      const type = reportType(p[3]);
      const offset = Number(sp.get("offset") || reportStart(type));
      return [`/user/report${qs({ name, type, offset, ...clock() })}`];
    }
    case "loved":
      return [`/user/loved${qs({ name, page })}`];
    case "journal":
      return p[3] ? [] : [`/user/journal${qs({ name, page })}`];
    case "following":
    case "followers":
      return [`/user/${p[2]}${qs({ name })}`];
    case "earworms":
      return [`/user/obsessions${qs({ name, page })}`];
    case "soundalikes":
      return [`/user/neighbours${qs({ name })}`];
    case "tags": {
      const tag = sp.get("tag");
      return [`/user/tags${qs({ name, tag, page })}`];
    }
    case "playlists":
    case "events":
      return [`/user/${p[2]}${qs({ name })}`];
    default:
      return [];
  }
}

function apisFor(url: string): string[] {
  const at = new URL(url, location.origin);
  const first = apiFor(at.pathname);
  if (!first) return [];
  const p = at.pathname.split("/").filter(Boolean);
  if (p[0] !== "user" || !p[1]) return [first];
  return [first, ...userTabApi(p, at.searchParams, dec(p[1]))];
}

function Staff() {
  const { me } = useAuth();
  if (!me?.admin)
    return (
      <div className="wrap page narrow">
        <h1 className="page-title">{t("common.admin")}</h1>
        <Empty>{t("common.adminOnly")}</Empty>
      </div>
    );
  return <AdminPage />;
}

function SettingsRoute() {
  const { tab = "profile" } = useParams();
  if (isSettingsTab(tab)) {
    // The lazy tab reports a failed import through the route's error boundary.
    void settingsTabs[tab]().catch(() => {});
  }
  return <Settings tab={tab} />;
}

const U = (tab: ComponentProps<typeof UserPage>["tab"]) => <UserPage tab={tab} />;
const pages = createRoutesFromElements(
  <>
    <Route path="/" element={<Home />} />
    <Route path="/charts" element={<Charts />} />
    <Route path="/charts/maker" element={<ChartMaker />} />
    <Route path="/leaderboards" element={<LeaderboardsPage />} />
    <Route path="/leaderboards/:board" element={<LeaderboardsPage />} />
    <Route path="/music" element={<Charts />} />
    <Route path="/search" element={<SearchPage />} />
    <Route path="/music/:artist" element={<ArtistPage tab="overview" />} />
    <Route path="/music/:artist/+tracks" element={<ArtistPage tab="tracks" />} />
    <Route path="/music/:artist/+albums" element={<ArtistPage tab="albums" />} />
    <Route path="/music/:artist/+similar" element={<ArtistPage tab="similar" />} />
    <Route path="/music/:artist/+images" element={<ArtistPage tab="images" />} />
    <Route path="/music/:artist/+images/:image" element={<ArtistPage tab="images" />} />
    <Route path="/music/:artist/+wiki" element={<ArtistPage tab="wiki" />} />
    <Route path="/music/:artist/+listeners" element={<ArtistPage tab="listeners" />} />
    <Route path="/music/:artist/+shoutbox" element={<ArtistPage tab="shoutbox" />} />
    <Route path="/music/:artist/+wall" element={<ArtistPage tab="shoutbox" />} />
    <Route path="/music/:artist/:album" element={<AlbumPage tab="overview" />} />
    <Route path="/music/:artist/:album/+images" element={<AlbumPage tab="images" />} />
    <Route path="/music/:artist/:album/+images/:image" element={<AlbumPage tab="images" />} />
    <Route path="/music/:artist/:album/+wiki" element={<AlbumPage tab="wiki" />} />
    <Route path="/music/:artist/_/:track" element={<TrackPage tab="overview" />} />
    <Route path="/music/:artist/_/:track/+wiki" element={<TrackPage tab="wiki" />} />
    <Route path="/tag/:tag" element={<TagPage tab="overview" />} />
    <Route path="/tag/:tag/+wiki" element={<TagPage tab="wiki" />} />
    <Route path="/user/:name" element={U("overview")} />
    <Route path="/user/:name/library" element={U("library")} />
    <Route path="/user/:name/library/music/:artist" element={U("library-artist")} />
    <Route path="/user/:name/library/:kind" element={U("library")} />
    <Route path="/user/:name/listening-report" element={U("report")} />
    <Route path="/user/:name/listening-report/:type" element={U("report")} />
    <Route path="/user/:name/journal" element={U("journal")} />
    <Route path="/user/:name/journal/new" element={U("journal-new")} />
    <Route path="/user/:name/journal/:post" element={U("journal-post")} />
    <Route path="/user/:name/journal/:post/edit" element={U("journal-edit")} />
    {(
      [
        "following",
        "followers",
        "loved",
        "obsessions",
        "playlists",
        "events",
        "neighbours",
        "tags",
        "shoutbox",
        "cosmetics",
      ] as const
    ).map((tab) => (
      <Route key={tab} path={`/user/:name/${tab}`} element={U(tab)} />
    ))}
    <Route path="/user/:name/full-orbit" element={<FullOrbit />} />
    <Route path="/user/:name/full-orbit/:year" element={<FullOrbit />} />
    <Route path="/user/:name/wall" element={U("shoutbox")} />
    <Route path="/user/:name/earworms" element={U("obsessions")} />
    <Route path="/user/:name/soundalikes" element={U("neighbours")} />
    <Route path="/events" element={<EventsPage />} />
    <Route
      path="/events/add"
      element={
        <Private>
          <EventAdd />
        </Private>
      }
    />
    <Route path="/event/:id" element={<EventPage />} />
    <Route
      path="/event/:id/edit"
      element={
        <Private>
          <EventEdit />
        </Private>
      }
    />
    <Route path="/playlist/:id" element={<PlaylistPage />} />
    <Route path="/login" element={<AuthPage mode="login" />} />
    <Route path="/join" element={<AuthPage mode="join" />} />
    <Route path="/join/oauth" element={<OAuthJoinPage />} />
    <Route path="/forgot" element={<ForgotPage />} />
    <Route path="/reset" element={<ResetPage />} />
    <Route path="/verify" element={<VerifyPage />} />
    <Route
      path="/settings"
      element={
        <Private>
          <SettingsRoute />
        </Private>
      }
    />
    <Route
      path="/settings/:tab"
      element={
        <Private>
          <SettingsRoute />
        </Private>
      }
    />
    <Route path="/moderation" element={<Navigate to="/admin/reports" replace />} />
    <Route
      path="/admin/*"
      element={
        <Private>
          <Staff />
        </Private>
      }
    />
    <Route
      path="/inbox"
      element={
        <Private>
          <Inbox />
        </Private>
      }
    />
    <Route
      path="/messages"
      element={
        <Private>
          <MessagesPage view="inbox" />
        </Private>
      }
    />
    <Route
      path="/messages/requests"
      element={
        <Private>
          <MessagesPage view="requests" />
        </Private>
      }
    />
    <Route
      path="/messages/to/:name"
      element={
        <Private>
          <MessagesPage view="new" />
        </Private>
      }
    />
    <Route
      path="/messages/new"
      element={
        <Private>
          <MessagesPage view="compose" />
        </Private>
      }
    />
    <Route
      path="/messages/g/:id"
      element={
        <Private>
          <MessagesPage view="group" />
        </Private>
      }
    />
    <Route
      path="/messages/:id"
      element={
        <Private>
          <MessagesPage view="thread" />
        </Private>
      }
    />
    <Route
      path="/recommended"
      element={
        <Private>
          <Recommended />
        </Private>
      }
    />
    <Route
      path="/import"
      element={
        <Private>
          <ImportPage />
        </Private>
      }
    />
    <Route
      path="/scrobble"
      element={
        <Private>
          <ScrobblePage />
        </Private>
      }
    />
    <Route
      path="/connect"
      element={
        <Private>
          <Connect />
        </Private>
      }
    />
    <Route
      path="/welcome"
      element={
        <Private>
          <Onboarding />
        </Private>
      }
    />
    <Route path="/invites" element={<Invites />} />
    <Route path="/invite/:name" element={<InviteLanding />} />
    <Route path="/changelog" element={<Changelog />} />
    <Route path="/terms" element={<Terms />} />
    <Route path="/privacy" element={<PrivacyPolicy />} />
    <Route path="/help" element={<Help />} />
    <Route path="/developers" element={<Developers />} />
    <Route path="/guidelines" element={<Guidelines />} />
    <Route path="*" element={<NotFound />} />
  </>
);

function Pages() {
  useEffect(scheduleReporting, []);
  return useRoutes(pages);
}

function LookAhead() {
  const { pathname, search } = useLocation();
  const cancelOnNavigation = useRef<() => void>(undefined);

  useEffect(() => {
    const root = document.getElementById("root");
    if (!root) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let intent: { anchor: HTMLAnchorElement; source: "pointer" | "focus" } | undefined;
    let pending: string | undefined;
    const cancel = () => {
      clearTimeout(timer);
      intent = undefined;
      if (pending) cancelPrefetch(pending);
      pending = undefined;
    };
    const onIntent = (event: Event) => {
      const source = event.type.startsWith("pointer") ? "pointer" : "focus";
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (event.type !== "pointerover" && event.type !== "focusin") {
        if (intent?.source !== source || !intent.anchor.contains(target)) return;
        const related = "relatedTarget" in event ? event.relatedTarget : null;
        if (!(related instanceof Node && intent.anchor.contains(related))) cancel();
        return;
      }
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement) || anchor === intent?.anchor || !root.contains(anchor)) return;
      const { pathname, search } = anchor;
      if (
        !canPrefetch() ||
        anchor.origin !== location.origin ||
        anchor.target ||
        anchor.hasAttribute("download") ||
        isServerLink(pathname) ||
        pathname.startsWith("/api/") ||
        pathname + search === location.pathname + location.search
      )
        return;
      cancel();
      intent = { anchor, source };
      timer = setTimeout(() => {
        if (!canPrefetch() || !root.contains(anchor)) return;
        prefetchRouteAssets(pathname);
        const path = apiFor(pathname);
        if (path) {
          pending = path;
          prefetch(path, { artwork: true });
        }
      }, 150);
    };
    const events = ["pointerover", "pointerout", "pointercancel", "focusin", "focusout"];
    for (const event of events) root.addEventListener(event, onIntent, { passive: true });
    cancelOnNavigation.current = cancel;
    return () => {
      cancelOnNavigation.current = undefined;
      cancel();
      for (const event of events) root.removeEventListener(event, onIntent);
    };
  }, []);

  useEffect(() => cancelOnNavigation.current?.(), [pathname, search]);

  return null;
}

for (const path of apisFor(location.pathname + location.search)) prefetch(path);

function routeFamily(pathname: string) {
  const [, family, name] = pathname.split("/");
  if (family === "messages" || family === "settings") return `/${family}`;
  if (family === "user" && name) return `/user/${name}`;
  if (family === "music" || family === "tag") return pathname.split("/+", 1)[0]!;
  return pathname;
}

function Routed() {
  const { pathname } = useLocation();
  return (
    <Suspense key={routeFamily(pathname)} fallback={<Spinner page />}>
      <Pages />
    </Suspense>
  );
}

const boot = (window as { __ME?: ShellSession }).__ME;

// Full Orbit is a full-screen page with its own top bar.
function SiteChrome({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return routeEntryFor(pathname) === "orbit" ? null : children;
}

function App() {
  const [me, setMeRaw] = useState<Me | null | undefined>(boot?.user === null ? null : undefined);
  const ready = me !== undefined;
  const [sessionError, setSessionError] = useState(false);
  const pageTheme = usePageTheme();
  const themePref = me?.theme ?? pageTheme;
  // Wait for the session check, or a signed-in reload would forget the remembered theme.
  useEffect(() => {
    if (ready) applyTheme(themePref);
  }, [themePref, ready]);

  // API responses depend on the viewer, so a change of viewer refetches everything.
  const setMe = useCallback((value: SetStateAction<Me | null>) => {
    if (typeof value !== "function") setUnreadViewer(value);
    setMeRaw((prev) => {
      const next = typeof value === "function" ? value(prev ?? null) : value;
      const previousId = prev === undefined ? boot?.user?.id : prev?.id;
      if (previousId !== next?.id || (prev && prev.username !== next?.username)) invalidateAll();
      return next;
    });
  }, []);
  const refresh = useCallback(() => {
    setSessionError(false);
    api<MeResponse>("/me")
      .then((r) => {
        sessionRefreshFailed = false;
        setMe(r.user);
      })
      .catch((e) => {
        setSessionError(true);
        if (sessionRefreshFailed) return;
        sessionRefreshFailed = true;
        log.warn("could not refresh session", { error: e });
      });
  }, [setMe]);
  useEffect(() => {
    if (boot?.user !== null) refresh();
  }, [refresh]);

  useEffect(() => {
    liveConnect(!!me?.id, me?.id ?? 0);
  }, [me?.id]);
  useEffect(() => {
    if (!me?.impersonating) return;
    const check = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [me?.impersonating, refresh]);
  useEffect(() => {
    const onScrobble = () => {
      if (me) refreshListening(me.username);
    };
    window.addEventListener("spin:scrobble", onScrobble);
    return () => window.removeEventListener("spin:scrobble", onScrobble);
  }, [me?.username]);
  useLive((e) => {
    if (e.t === "open" && e.again) {
      invalidateAll();
      refresh();
      return;
    }
    if (e.t === "notification") {
      if (me) updateUnreadCounts(me.id, { unread: e.unread });
      return;
    }
    applyDmEvent(e);
    if (me && "counts" in e) updateUnreadCounts(me.id, { dm: e.counts });
    if (me && !me.impersonating && (e.t === "dm" || e.t === "dm-group")) {
      void showDmBrowserNotification(me.id, e).catch((error) => {
        log.debug("could not display browser notification", { error });
      });
    }
  });

  // Keep the signed-in UI gated until its roles, banners and appearance are known.
  if (me === undefined)
    return (
      <>
        <header className="site-header bg-site-bar">
          <div className="wrap">
            <span className="logo">
              <Logo />
            </span>
          </div>
        </header>
        {sessionError ? (
          <main className="wrap">
            <p role="alert">{t("common.somethingWrong")}</p>
            <button type="button" className="btn" onClick={refresh}>
              {t("common.tryAgain")}
            </button>
          </main>
        ) : (
          <Spinner page />
        )}
      </>
    );
  return (
    <Theme theme={sonosphereTheme} mode={themePref}>
      <LinkProvider component={RouteLink}>
        <AuthContext.Provider value={{ me, setMe, refresh }}>
          <BrowserRouter>
            <PersonalShellTheme />
            <Favicon />
            <PageMetadata />
            <PlayerProvider>
              <ScrollTop />
              <LookAhead />
              <SiteChrome>
                <Header />
                <HeaderAnnouncement />
                <ImpersonationBanner />
                <VerifyBanner />
                <OrbitBanner />
              </SiteChrome>
              <main>
                <Routed />
              </main>
              <SiteChrome>
                <Footer />
              </SiteChrome>
              <Hud />
            </PlayerProvider>
          </BrowserRouter>
        </AuthContext.Provider>
      </LinkProvider>
    </Theme>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (isStaleBuild(error)) {
      recoverAsset();
      return;
    }
    captureRenderError(error, info);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ padding: 24 }}>
        <p>{t("common.somethingWrong")}</p>
        <button type="button" onClick={() => this.setState({ failed: false })}>
          {t("common.tryAgain")}
        </button>
      </div>
    );
  }
}

// Bun can re-evaluate this entry during HMR; keep one React root for the page.
const g = globalThis as typeof globalThis & {
  __spinRoot?: ReturnType<typeof createRoot>;
  __spinAssetRecoveryListening?: boolean;
};
if (!g.__spinAssetRecoveryListening) {
  g.__spinAssetRecoveryListening = true;
  window.addEventListener(
    "error",
    (event) => {
      if (isFailedBuildLink(event)) recoverAsset();
    },
    true
  );
}
captureEarlyErrors();
registerPwa();
// The guest shell can paint on its own. Wait for the app layout styles before replacing it.
const stylesheet = document.querySelector<HTMLLinkElement>("#app-styles");
function render() {
  const root = (g.__spinRoot ??= createRoot(document.getElementById("root")!));
  root.render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
}

const initialChunk = chunkFor(location.pathname);
if (
  initialChunk &&
  [
    modules.home,
    modules.artist,
    modules.album,
    modules.track,
    modules.charts,
    modules.leaderboards,
    modules.chartMaker,
    modules.search,
    modules.tag,
    modules.user,
    modules.events,
    modules.event,
    modules.playlist,
    modules.auth,
    modules.invites,
    modules.changelog,
    modules.terms,
    modules.privacy,
    modules.guidelines,
  ].some((load) => load === initialChunk)
) {
  void initialChunk().catch((e) => {
    log.debug("could not preload initial page chunk", { path: location.pathname, error: e });
  });
}

// A translation that fails to load leaves the page in English rather than blank.
const mount = () =>
  loadLocale(boot?.user?.locale)
    .catch((error) => log.warn("could not load shell translations", { error }))
    .then(() => chunkFor(location.pathname)?.())
    .then(render, render);

if (stylesheet?.media === "print") {
  stylesheet.addEventListener("load", mount, { once: true });
  stylesheet.addEventListener("error", mount, { once: true });
} else {
  mount();
}
import { PersonalShellTheme } from "./ui/profile-accent";
import { Favicon } from "./ui/favicon";
