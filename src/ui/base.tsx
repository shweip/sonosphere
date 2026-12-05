import { Lockup, Mark } from "./brand";
import { RightIcon, Spinner } from "../icons";
import { memo, Suspense, useRef, useState, type ReactNode, type Ref } from "react";
import { Button, Pages, RouteLink, Select } from "../kit";
import { Link, NavLink, useSearchParams } from "react-router-dom";
import { DatePicker } from "../datepicker";
import { imageUrl, periods, useParam, userUrl, type ApiError } from "../lib";
import { ImageWithFallback } from "./image";
import { t } from "../i18n";
import { CosmeticAvatar } from "./cosmetics";
import type { UserAppearance } from "../../shared/username-fonts";
import sonia from "../../brand/sonia.webp";

export function Art({
  image,
  kind = "album",
  loading = "lazy",
}: {
  image?: string | null;
  kind?: "artist" | "album" | "user";
  loading?: "lazy" | "eager";
}) {
  const src = image ? imageUrl(image, "small") : null;
  const className = `art art-${kind} art-none`;
  const fallback = (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      {kind === "album" ? (
        <path fillRule="evenodd" d="M50 20a30 30 0 1 0 0 60 30 30 0 0 0 0-60Zm0 21a9 9 0 1 1 0 18 9 9 0 0 1 0-18Z" />
      ) : (
        <>
          <circle cx="50" cy="39" r="17" />
          <path d="M16 100c0-21 15-34 34-34s34 13 34 34Z" />
        </>
      )}
    </svg>
  );
  if (loading === "eager")
    return (
      <span className={`image-frame ${className} art-eager`}>
        {fallback}
        {src && (
          <img key={src} src={src} alt="" loading={loading} onError={(event) => (event.currentTarget.hidden = true)} />
        )}
      </span>
    );
  return <ImageWithFallback src={src} alt="" className={className} fallback={fallback} />;
}

export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="state empty">
    <img className="mascot" src={sonia} alt="" width={400} height={519} loading="lazy" />
    {children}
  </div>
);
export function ErrorBox({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  const heading = error.status === 404 ? t("common.nothingHere") : t("common.somethingWrong");
  const message = error.message.replace(/\.$/, "") === heading.replace(/\.$/, "") ? "" : error.message;
  return (
    <div className="state error">
      <strong>{heading}</strong> {message}
      {onRetry && (
        <>
          {" "}
          <Button kind="link" type="button" onClick={onRetry}>
            {t("common.tryAgain")}
          </Button>
        </>
      )}
    </div>
  );
}

export function Async<T>({
  q,
  children,
}: {
  q: { data: T | null; error: ApiError | null; loading: boolean };
  children: (data: T) => ReactNode;
}) {
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return null;
  return <>{children(q.data)}</>;
}
export function Section({
  title,
  more,
  moreLabel = t("common.viewAll"),
  aside,
  foot,
  sub,
  sectionRef,
  children,
}: {
  title: ReactNode;
  more?: string;
  moreLabel?: string;
  aside?: ReactNode;
  foot?: boolean;
  sub?: boolean;
  sectionRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  const Heading = sub ? "h3" : "h2";
  return (
    <section ref={sectionRef} className={sub ? "section sub" : "section"}>
      <header className="section-head">
        <Heading>{more ? <RouteLink href={more}>{title}</RouteLink> : title}</Heading>
        {aside}
        {more && !foot && (
          <RouteLink className="more" href={more}>
            {moreLabel} <RightIcon />
          </RouteLink>
        )}
      </header>
      {children}
      {more && foot && (
        <p className="more-link">
          <RouteLink className="more" href={more}>
            {moreLabel} <RightIcon />
          </RouteLink>
        </p>
      )}
    </section>
  );
}
export const Stat = ({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) => (
  <div className="stat">
    <div className="stat-label">{label}</div>
    <div className="stat-value">{value}</div>
    {hint && <div className="stat-hint">{hint}</div>}
  </div>
);
export function Tabs({ items }: { items: [string, string, boolean?][] }) {
  return (
    <nav className="tabs">
      {items.map(([to, label, end]) => (
        <NavLink key={to} to={to} end={end ?? false}>
          {label}
        </NavLink>
      ))}
    </nav>
  );
}
function PeriodPicker({ def }: { def: string }) {
  const [period, setPeriod] = useParam("period", def);
  return <Select label={t("common.timePeriod")} value={period} onChange={setPeriod} options={periods()} />;
}

export function dayStart(day: string | null, end = false) {
  if (!day) return undefined;
  const midnight = new Date(day + "T00:00:00");
  if (end) midnight.setDate(midnight.getDate() + 1);
  return Math.floor(midnight.getTime() / 1000);
}

/** The picked period, or the picked days as Unix seconds, the last day included. */
export function useRange(def = "overall") {
  const [sp] = useSearchParams();
  return { period: sp.get("period") || def, from: dayStart(sp.get("from")), to: dayStart(sp.get("to"), true) };
}

/** A fixed period, or any span of days from the calendar. */
export function DateRange({ def = "overall" }: { def?: string }) {
  const [sp, setSp] = useSearchParams();
  const from = sp.get("from") || "";
  const to = sp.get("to") || "";

  const set = (k: string, v: string) =>
    setSp((prev) => {
      const n = new URLSearchParams(prev);
      if (v) n.set(k, v);
      else n.delete(k);
      n.delete("page");
      n.delete("before");
      return n;
    });

  const clear = () =>
    setSp((prev) => {
      const n = new URLSearchParams(prev);
      n.delete("from");
      n.delete("to");
      n.delete("page");
      n.delete("before");
      return n;
    });

  return (
    <span className="daterange">
      <label>
        {t("user.from")}{" "}
        <DatePicker
          compact
          label={t("user.from")}
          placeholder={t("user.anyDate")}
          value={from}
          onChange={(v) => set("from", v)}
          max={to || "now"}
        />
      </label>
      <label>
        {t("user.toLower")}{" "}
        <DatePicker
          compact
          label={t("user.to")}
          placeholder={t("user.anyDate")}
          value={to}
          onChange={(v) => set("to", v)}
          min={from || undefined}
          max="now"
        />
      </label>
      {from || to ? (
        <Button kind="link" onClick={clear}>
          {t("user.clear")}
        </Button>
      ) : (
        <PeriodPicker def={def} />
      )}
    </span>
  );
}
export function Pager({ total, limit }: { total: number; limit: number }) {
  const [page, setPage] = useParam("page", "1");
  const pages = Math.ceil(total / limit);
  if (pages <= 1) return null;
  const go = (p: number) => {
    setPage(String(p));
    window.scrollTo({ top: 0 });
  };
  return <Pages page={Number(page)} pages={pages} onChange={go} />;
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useAction({ immediate = false }: { immediate?: boolean } = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const lock = useRef(false);
  const run = async (fn: () => Promise<string | void>) => {
    if (lock.current) return;
    lock.current = true;
    if (immediate) setBusy(true);
    // only a request slow enough to notice puts a spinner in its button
    const slow = immediate ? undefined : setTimeout(() => setBusy(true), 150);
    try {
      const msg = (await fn()) || "";
      setError("");
      setDone(msg);
    } catch (e) {
      setDone("");
      setError(errorText(e));
    } finally {
      clearTimeout(slow);
      lock.current = false;
      setBusy(false);
    }
  };
  let note: ReactNode = null;
  if (error)
    note = (
      <p className="form-error" role="alert">
        {error}
      </p>
    );
  else if (done)
    note = (
      <p className="form-ok" role="status">
        {done}
      </p>
    );
  return { busy, run, note, error };
}
export const Avatar = memo(function Avatar({
  user,
  size = 40,
  plain,
}: {
  user: UserAppearance & { username: string; image?: string | null };
  size?: number;
  plain?: boolean;
}) {
  const picture = <Art image={user.image} kind="user" />;
  const inner =
    size < 40 ? (
      picture
    ) : (
      <CosmeticAvatar name={user.username} size={size} appearance={user}>
        {picture}
      </CosmeticAvatar>
    );
  return plain ? (
    <span className="avatar" style={{ width: size, height: size }} aria-hidden>
      {inner}
    </span>
  ) : (
    <Link
      to={userUrl(user.username)}
      className="avatar"
      style={{ width: size, height: size }}
      aria-label={user.username}
    >
      {inner}
    </Link>
  );
});

export const Logo = () => (
  <span className="wordmark" role="img" aria-label="sonosphere">
    <Lockup />
    <Mark className="brand-mark logo-small" />
  </span>
);
export const Pane = ({ children }: { children: ReactNode }) => (
  <Suspense fallback={<Spinner page />}>{children}</Suspense>
);
