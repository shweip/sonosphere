import { loginBanned, refuseBannedSignup } from "./ips";
import { bad, fail } from "../http";
import { clearAdminClaims, configAdminClaims, configAdmins, isStaff, roleOf, syncAdmins } from "../site/roles";
import { setting } from "../site/settings";
import { type User } from "../users/repo";
import { norm, now, rid } from "../util";
import { passwordMatches } from "./password";
import * as repo from "./repo";
import type { OAuthLink } from "./oauth/repo";
import { clearActAsCookie, sessionCookie } from "./session";
import type { Me } from "../../shared/auth";
import { isLocale, type Locale } from "../../shared/i18n/core";
import { storedProfileLinks } from "../../shared/profile-links";
import { checkUsername } from "../account/username-policy";
import { usernameUnavailable } from "../account/usernames";
import { userAppearance } from "../users/appearance";
import { parsePlaybackOrder } from "../../shared/playback";
import { scrobblesPaused } from "../../shared/listening";

export async function me(u: User, actor?: User | null): Promise<Me> {
  if (!u.access) {
    const { accessFor } = await import("../access/service");
    u = { ...u, access: await accessFor(u.id) };
  }
  const details = await repo.meDetails(u.id, isStaff(u));
  return {
    ...userAppearance(details ?? {}),
    id: u.id,
    username: u.username,
    email: u.email,
    realname: u.realname,
    pronouns: u.pronouns,
    about: u.about,
    country: u.country,
    links: storedProfileLinks(u.profileLinks),
    image: u.imageId,
    banner: u.bannerId,
    hideRecent: u.hideRecent,
    privateListening: u.privateListening,
    scrobblesPausedUntil: scrobblesPaused(u.scrobblesPausedUntil, now()) ? u.scrobblesPausedUntil : null,
    shoutsEnabled: u.shoutsEnabled,
    notifyPopups: u.notifyPopups,
    registeredAt: u.registeredAt,
    admin: isStaff(u),
    role: roleOf(u),
    access: u.access,
    suspended: u.suspended,
    openReports: details?.openReports ?? 0,
    unread: details?.unread ?? 0,
    dm: { unread: details?.dmUnread ?? 0, requests: details?.dmRequests ?? 0 },
    dmPolicy: u.dmPolicy || "requests",
    emailNotify: u.emailNotify,
    emailMuted: u.emailMuted.split(",").filter(Boolean),
    theme: u.theme === "dark" || u.theme === "light" ? u.theme : "system",
    locale: isLocale(u.locale) ? u.locale : "",
    playbackOrder: parsePlaybackOrder(u.playbackOrder),
    useProfileTheme: u.useProfileTheme,
    emailVerified: !!u.emailVerifiedAt,
    pendingEmail: details?.pendingEmail ?? null,
    hasPassword: !!u.passwordHash,
    impersonating: actor && actor.id !== u.id ? { by: actor.username } : null,
  };
}

export const MIN_PASSWORD = 8;
export const hashPassword = (password: string): Promise<string> =>
  Bun.password.hash(password, { algorithm: "bcrypt", cost: 10 });
// per account and address, so a stranger elsewhere can't lock the owner out
export const loginKey = (ip: string, ident: string, account: User | null) =>
  `login-id:${account ? account.id : `as:${norm(ident)}`}:${ip}`;
export { confirmedBy, passwordMatches } from "./password";
export const validEmail = (email: string) =>
  /^[^@\s\u0000-\u001f\u007f]+@[^@\s\u0000-\u001f\u007f]+\.[^@\s\u0000-\u001f\u007f]+$/.test(email);

export async function startSession(headers: Headers, userId: number, req?: Request): Promise<void> {
  const token = rid(24);
  await repo.createSession(token, userId, req);
  headers.append("Set-Cookie", sessionCookie(token));
  headers.append("Set-Cookie", clearActAsCookie());
}
export async function endSession(headers: Headers, token = ""): Promise<void> {
  if (token) await repo.deleteSession(token);
  headers.append("Set-Cookie", sessionCookie("", 0));
  headers.append("Set-Cookie", clearActAsCookie());
}

export async function checkNewAccount(username: string, email: string, ip: string): Promise<void> {
  const open = await setting("registrationsOpen");
  checkUsername(username);
  if (!validEmail(email)) bad("enterValidEmailAddress");
  const [claimed, unavailable, taken] = await Promise.all([
    open ? true : configAdminClaims().then((claims) => claims.has(norm(username))),
    usernameUnavailable(username),
    repo.emailTaken(email),
  ]);
  if (!claimed) fail(403, "registrationsClosedMoment");
  if (unavailable) bad("usernameTaken");
  if (taken) bad("accountEmailAlreadyExists");
  await refuseBannedSignup(email, ip);
}
// An empty passwordHash makes an account that signs in only through OAuth until a password is set.
export async function createAccount(
  username: string,
  email: string,
  passwordHash: string,
  locale: Locale,
  emailVerified = false,
  link?: OAuthLink
): Promise<User> {
  const user = await repo.createUser(username, email, passwordHash, locale, emailVerified, link);
  // an account named in ADMIN_USERS becomes staff the moment it exists
  if ((await configAdmins()).includes(norm(username))) {
    clearAdminClaims();
    await syncAdmins();
  }
  return user;
}

export async function signUp(
  username: string,
  email: string,
  password: string,
  locale: Locale,
  ip: string
): Promise<User> {
  if (password.length < MIN_PASSWORD) bad("passwordsNeedLeast8Characters");
  await checkNewAccount(username, email, ip);
  return createAccount(username, email, await hashPassword(password), locale);
}

export async function logIn(ident: string, password: string, ip: string, account?: User | null): Promise<User> {
  const u = account === undefined ? await repo.findByLogin(norm(ident)) : account;
  if (!u || !(await passwordMatches(u, password))) return fail(401, "wrongUsernamePassword");
  if (u.banned) return fail(403, "accountBanned");
  if (await loginBanned(u, ip)) return fail(403, "bannedFromService");
  return u;
}
