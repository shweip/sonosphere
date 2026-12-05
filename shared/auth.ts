import type { Locale } from "./i18n/core";
import type { PlaybackSource } from "./playback";
import type { Role } from "./site";
import type { ProfileLink } from "./profile-links";
import type { UserAppearance } from "./username-fonts";

export type DmCounts = { unread: number; requests: number };

export type Me = UserAppearance & {
  id: number;
  username: string;
  email: string;
  realname: string;
  pronouns: string;
  about: string;
  country: string;
  links: ProfileLink[];
  image: string | null;
  banner: string | null;
  hideRecent: boolean;
  privateListening: boolean;
  /** Unix seconds, 0 until turned back on, null when scrobbling. */
  scrobblesPausedUntil: number | null;
  shoutsEnabled: boolean;
  notifyPopups: boolean;
  registeredAt: number;
  admin: boolean;
  role: Role;
  access?: import("./access").Access;
  suspended: boolean;
  openReports: number;
  unread: number;
  dm: DmCounts;
  dmPolicy: string;
  emailNotify: string;
  emailMuted: string[];
  theme: "light" | "system" | "dark";
  locale: Locale | "";
  playbackOrder: PlaybackSource[];
  useProfileTheme?: boolean;
  emailVerified: boolean;
  pendingEmail: string | null;
  hasPassword: boolean;
  impersonating: { by: string } | null;
};

export type MeResponse = { user: Me | null };
export type ShellSession = { user: Pick<Me, "id" | "locale"> | null };
export type Session = { user: Me };
export type AuthConfig = { turnstile: string | null; oauth: OAuthProvider[] };
export type OAuthProvider = { id: string; label: string };
export type Logins = {
  hasPassword: boolean;
  providers: (OAuthProvider & { connected: { name: string; since: number } | null })[];
};
export type OAuthPending = { provider: string; username: string; email: string };
export type OAuthCreated = { user: Me; next: string };
export type Ok = { ok: true };
export const UNVERIFIED_DAYS = 14;

const BASE = "https://x.invalid";

export function safeNext(n: unknown): string {
  if (typeof n !== "string" || n.length > 300 || !n.startsWith("/")) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(n)) return "/";
  const url = new URL(n, BASE);
  return url.origin === BASE ? url.pathname + url.search + url.hash : "/";
}
