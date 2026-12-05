import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { CloseIcon } from "../icons";
import { t, tx } from "../i18n";
import { useAuth, useLive } from "../lib";
import { Avatar } from "./base";
import { NoticeText } from "./notice";
import { ScrobbleReceiptItem, useScrobbleReceipts } from "./scrobble-receipt";
import { Username } from "./username";
import type { DmUser } from "../../shared/dm";
import { EVENT_CHANGE } from "../../shared/event-notifications";
import { NEW_RELEASE } from "../../shared/releases";

type Toast = { id: string; user: { username: string; image: string | null } | null; to?: string; body: ReactNode };

const MAX = 3;
const SHOWN_MS = 6000;

function message(from: DmUser, body: string, where?: string) {
  const name = (
    <b>
      <Username user={from} />
    </b>
  );
  return (
    <>
      <span>{where ? tx("messages.hudInGroup", { name, group: where }) : name}</span>
      <span className="muted">{body}</span>
    </>
  );
}

export function Hud() {
  const { me } = useAuth();
  const { pathname } = useLocation();
  const { receipts, dropReceipt } = useScrobbleReceipts();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const add = (toast: Toast) => {
    if (toast.to === pathname) return;
    setToasts((v) => [...v.filter((x) => x.id !== toast.id), toast].slice(-MAX));
  };
  const drop = (id: string) => setToasts((v) => v.filter((x) => x.id !== id));

  useLive((e) => {
    if (!me?.notifyPopups) return;
    if (e.t === "notification") {
      const n = e.notification;
      const system = n.type === EVENT_CHANGE || n.type === NEW_RELEASE;
      if (pathname === "/inbox" || n.type === "message" || (!n.actor.username && !system)) return;
      add({
        id: `n${n.id}`,
        user: n.actor.username ? { username: n.actor.username, image: n.actor.image } : null,
        body: <NoticeText n={n} me={me.username} />,
      });
    } else if (e.t === "dm" && !e.thread.muted && e.message.from !== me.id) {
      add({
        id: `d${e.message.id}`,
        user: e.thread.user,
        to: `/messages/${e.thread.id}`,
        body: message(e.thread.user, e.message.body),
      });
    } else if (e.t === "dm-group" && e.message.from !== me.id && !e.message.event) {
      if (!e.toast) return;
      const { from, name } = e.toast;
      add({
        id: `g${e.message.id}`,
        user: from,
        to: `/messages/g/${e.groupId}`,
        body: message(from, e.message.body, name),
      });
    }
  });

  if (!toasts.length && !receipts.length) return null;
  return (
    <ol className={receipts.length ? "hud hud-with-receipts" : "hud"} aria-live="polite">
      {receipts.map((notice) => (
        <ScrobbleReceiptItem key={notice.key} notice={notice} drop={dropReceipt} />
      ))}
      {toasts.map((toast) => (
        <HudItem key={toast.id} toast={toast} onDone={() => drop(toast.id)} />
      ))}
    </ol>
  );
}

function HudItem({ toast, onDone }: { toast: Toast; onDone: () => void }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => done.current(), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [held]);
  // following any link in it is as good as reading it
  const onClick = (e: MouseEvent) => {
    if (e.target instanceof Element && e.target.closest("a")) onDone();
  };
  return (
    <li
      className="hud-item"
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
    >
      {toast.user ? <Avatar user={toast.user} size={32} plain /> : <span className="avatar" aria-hidden="true" />}
      {toast.to ? (
        <Link className="hud-body" to={toast.to}>
          {toast.body}
        </Link>
      ) : (
        <div className="hud-body">{toast.body}</div>
      )}
      <button type="button" className="hud-x" aria-label={t("music.dismiss")} onClick={onDone}>
        <CloseIcon />
      </button>
    </li>
  );
}
