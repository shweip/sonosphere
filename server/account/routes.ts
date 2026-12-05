import { passwordChanged, startEmailChangeTx } from "../auth/email";
import * as jellyfin from "../jellyfin/service";
import { refuseBannedEmail } from "../auth/ips";
import { emailTaken } from "../auth/repo";
import { confirmedBy, endSession, hashPassword, me, MIN_PASSWORD, passwordMatches, validEmail } from "../auth/service";
import { POLICIES } from "../dm/service";
import { db, transact } from "../db/client";
import { confirmed, need, owner, poster } from "../guards";
import { recordChange } from "./history";
import { changeUsername, usernameStatus } from "./usernames";
import type { UsernameChanged, UsernameStatus } from "../../shared/account";
import { countryName } from "../../shared/countries";
import { isLocale } from "../../shared/i18n/core";
import { profileLinks } from "../../shared/profile-links";
import { PLAYBACK_SOURCES, type PlaybackSource } from "../../shared/playback";
import { isUsernameFont } from "../../shared/username-fonts";
import { profileColors } from "./profile-accent";
import { listeningChanged, listeningProfileChanged } from "../realtime";
import { bad, bool, fail, limitWindows, oneOf, Router, throttle, tokenOf, type Ctx, type Viewer } from "../http";
import { clearActAsCookie, invalidateSessionViewer } from "../auth/session";
import { audit, auditTx } from "../site/audit";
import {
  cleanupPreview,
  deleteAllScrobbles,
  deleteCleanupScrobbles,
  exportLoved,
  exportScrobbles,
} from "../listening/repo";
import type { CleanupKind, CleanupPreview, ExportRow, ScrobblesDeleted } from "../../shared/listening";
import { wakeDelivery } from "../mail";
import { EMAIL_KINDS, EMAIL_MODES } from "../../shared/notifications";
import { clean, now } from "../util";
import * as repo from "./repo";
import { accountArchive } from "./archive";
import type { ProfileSaved, ScrobblesCleared } from "../../shared/account";
import type { Me, MeResponse, Ok } from "../../shared/auth";

export const router = new Router();

router.get<UsernameStatus>("/api/me/username", (c) => usernameStatus(need(c)));

router.post<UsernameChanged>("/api/me/username", async (c) => {
  const user = confirmed(poster(c));
  await throttle(`username-change:${user.id}`, 20, 3600);
  const updated = await changeUsername(user.id, c.actor ?? user, c.body.username);
  listeningProfileChanged(user.id);
  return { id: updated.id, username: updated.username };
});

router.post<UsernameChanged>("/api/me/username/undo", async (c) => {
  const user = confirmed(poster(c));
  await throttle(`username-change:${user.id}`, 20, 3600);
  const updated = await changeUsername(user.id, c.actor ?? user, undefined, true);
  listeningProfileChanged(user.id);
  return { id: updated.id, username: updated.username };
});

router.patch<ProfileSaved>("/api/me", async (c) => {
  const u = need(c);
  const b = c.body;
  const useProfileTheme = b.useProfileTheme;
  if (useProfileTheme !== undefined && typeof useProfileTheme !== "boolean") return bad("chooseWhetherUseProfileTheme");
  const usernameFont = b.usernameFont;
  if (usernameFont !== undefined && !isUsernameFont(usernameFont)) return bad("chooseUsernameFontFromList");
  const colors = profileColors(b.profileAccent, b.profileAccentEnd);
  const links = b.links === undefined ? undefined : (profileLinks(b.links) ?? bad("invalidProfileLinks"));
  const email = b.email === undefined ? undefined : clean(b.email, 200).toLowerCase();
  if (email !== undefined && !validEmail(email)) bad("enterValidEmailAddress");
  const nextEmail = email !== u.email ? email : undefined;

  const realname = b.realname == null ? undefined : clean(b.realname, 60);
  const pronouns = b.pronouns == null ? undefined : clean(b.pronouns, 30);
  const about = b.about == null ? undefined : String(b.about).trim().slice(0, 2000);
  // a country saved before the list existed stays until it's changed
  const givenCountry = b.country == null ? undefined : clean(b.country, 60);
  const country = givenCountry && givenCountry !== u.country ? countryName(givenCountry) : givenCountry;
  if (givenCountry && !country) bad("pickCountryFromList");
  const publicChanges = { realname, pronouns, about, country, usernameFont, ...colors };
  const publicFields = { ...publicChanges, profileLinks: links === undefined ? undefined : JSON.stringify(links) };

  const dmPolicy = b.dmPolicy === undefined ? undefined : (oneOf(b.dmPolicy, POLICIES) ?? bad("pickWhoMessage"));
  const emailNotify =
    b.emailNotify === undefined
      ? undefined
      : (oneOf(
          b.emailNotify,
          EMAIL_MODES.map((m) => m[0])
        ) ?? bad("pickHowOftenGetEmails"));
  let emailMuted: string[] | undefined;
  if (Array.isArray(b.emailMuted)) {
    const picked: unknown[] = b.emailMuted;
    emailMuted = EMAIL_KINDS.map((k) => k[0]).filter((k) => picked.includes(k));
  }
  const theme = b.theme === undefined ? undefined : (oneOf(b.theme, ["light", "system", "dark"]) ?? bad("pickTheme"));
  const locale: Me["locale"] | undefined =
    b.locale === undefined ? undefined : b.locale === "" ? "" : isLocale(b.locale) ? b.locale : bad("pickLanguage");
  let playbackOrder: PlaybackSource[] | undefined;
  if (b.playbackOrder !== undefined) {
    const picked = b.playbackOrder;
    const whole =
      Array.isArray(picked) &&
      picked.length === PLAYBACK_SOURCES.length &&
      PLAYBACK_SOURCES.every((s) => picked.includes(s));
    playbackOrder = whole ? (picked as PlaybackSource[]) : bad("pickPlaybackSource");
  }
  const preferences = {
    useProfileTheme,
    hideRecent: b.hideRecent === undefined ? undefined : bool(b.hideRecent, u.hideRecent),
    privateListening: b.privateListening === undefined ? undefined : bool(b.privateListening, u.privateListening),
    shoutsEnabled: b.shoutsEnabled === undefined ? undefined : bool(b.shoutsEnabled, u.shoutsEnabled),
    notifyPopups: b.notifyPopups === undefined ? undefined : bool(b.notifyPopups, u.notifyPopups),
    dmPolicy,
    emailNotify,
    emailMuted,
    theme,
    locale,
    playbackOrder,
  };
  const fields = {
    ...publicFields,
    ...preferences,
    emailMuted: emailMuted?.join(","),
    playbackOrder: playbackOrder?.join(","),
  };
  const saved: ProfileSaved = { user: { id: u.id, ...publicChanges, links, ...preferences, pendingEmail: nextEmail } };
  const publicKeys = Object.keys(publicFields) as (keyof typeof publicFields)[];
  const hasPublicFields = publicKeys.some((key) => publicFields[key] !== undefined);
  const validatePublicChanges = (current: Viewer) => {
    if (colors.profileAccent !== undefined || colors.profileAccentEnd !== undefined) {
      const accent = colors.profileAccent === undefined ? current.profileAccent : colors.profileAccent;
      const accentEnd = colors.profileAccentEnd === undefined ? current.profileAccentEnd : colors.profileAccentEnd;
      profileColors(accent, accentEnd);
    }
    if (country && country !== current.country && !countryName(country)) bad("pickCountryFromList");
    // Public changes require a confirmed address; privacy settings and email changes don't.
    if (publicKeys.some((key) => publicFields[key] !== undefined && publicFields[key] !== current[key]))
      confirmed(poster({ ...c, user: current }));
  };
  validatePublicChanges(u);

  if (nextEmail !== undefined) {
    owner(c);
    if (await emailTaken(nextEmail, u.id)) bad("emailAlreadyUse");
    await limitWindows(
      { kind: "sliding", key: `email-change-m:${u.id}`, max: 1, seconds: 30, message: "waitBeforeAnotherAddress" },
      { kind: "fixed", key: `email-change:${u.id}`, max: 20, seconds: 86_400, message: "tooManyEmailChangesToday" }
    );
    await refuseBannedEmail(nextEmail);
  }

  const listeningFieldsChanged = fields.hideRecent !== undefined || fields.privateListening !== undefined;

  if (!hasPublicFields && nextEmail === undefined && emailNotify === undefined) {
    await repo.updateProfile(db, u, fields);
    invalidateSessionViewer(u.id);
    if (listeningFieldsChanged) listeningProfileChanged(u.id);
    return saved;
  }

  await transact(async (tx) => {
    const current = await repo.lockProfile(tx, u.id);
    validatePublicChanges(current);

    if (nextEmail !== undefined) {
      if (current.email !== u.email || current.passwordHash !== u.passwordHash)
        bad("credentialsChangedRefreshTryAgain");
      await startEmailChangeTx(tx, current, nextEmail);
    }
    // A digest starts counting from when it was picked.
    const digestAt = emailNotify !== undefined && emailNotify !== current.emailNotify ? now() : undefined;
    const updated = await repo.updateProfile(tx, current, { ...fields, digestAt });
    await recordChange(u.id, "realname", current.realname, updated.realname, tx);
  });
  invalidateSessionViewer(u.id);
  if (listeningFieldsChanged) listeningProfileChanged(u.id);
  if (nextEmail !== undefined) wakeDelivery();
  return saved;
});

router.post<MeResponse>("/api/me/stop-impersonating", async (c) => {
  const actor = c.actor ?? fail(401, "needLogin");
  const user = await me(actor);
  if (c.user && actor.id !== c.user.id) {
    await audit(actor, {
      action: "user.impersonate.stop",
      targetType: "user",
      targetId: c.user.id,
      label: c.user.username,
      subjectId: c.user.id,
    });
  }
  c.headers.append("Set-Cookie", clearActAsCookie());
  return { user };
});

router.post<Ok>("/api/me/password", async (c) => {
  const u = owner(c);
  if (!u.passwordHash) fail(403, "passwordRequiredForSecurityChange");
  const next = String(c.body.next || "");
  if (!(await passwordMatches(u, String(c.body.current || "")))) bad("currentPasswordIncorrect");
  if (next.length < MIN_PASSWORD) bad("passwordsNeedLeast8Characters");
  await repo.setPasswordHash(u.id, await hashPassword(next), u.passwordHash, tokenOf(c.req));
  await passwordChanged(u);
  return { ok: true };
});

router.post<Ok>("/api/me/delete", async (c) => {
  const u = owner(c);
  if (!(await confirmedBy(u, String(c.body.password || "")))) {
    if (!u.passwordHash) fail(403, "passwordRequiredForSecurityChange");
    bad("passwordIncorrect");
  }
  await repo.deleteAccount(u.id);
  jellyfin.forgetToken(u.id);
  // the sessions went with the account; this only clears the cookie
  await endSession(c.headers);
  return { ok: true };
});

router.post<ScrobblesCleared>("/api/me/clear-scrobbles", async (c) => {
  const u = need(c);
  const actor = c.actor && c.actor.id !== u.id ? c.actor : null;
  if (!actor && !(await confirmedBy(u, String(c.body.password || "")))) {
    if (!u.passwordHash) fail(403, "passwordRequiredForSecurityChange");
    bad("passwordIncorrect");
  }
  const deleted = await deleteAllScrobbles(
    u.id,
    actor
      ? (tx, deleted) =>
          auditTx(tx, actor, {
            action: "user.clear-scrobbles",
            targetType: "user",
            targetId: u.id,
            label: u.username,
            subjectId: u.id,
            note: "Cleared while acting as this user",
            data: { deleted },
          })
      : undefined
  );
  listeningChanged(u.id, "scrobbles");
  return { deleted };
});

const CLEANUP_KINDS = ["duplicates", "short", "range"] as const;

function cleanupSelection(c: Ctx): { kind: CleanupKind; range?: { from: number; to: number } } {
  const kind = oneOf(c.q.get("kind") ?? c.body.kind, CLEANUP_KINDS) ?? bad("pickCleanupKind");
  if (kind !== "range") return { kind };
  const day = (value: unknown) => {
    const parsed = typeof value === "string" ? exportDay(value) : undefined;
    return parsed ?? bad("pickCleanupRange");
  };
  const from = day(c.q.get("from") ?? c.body.from);
  const to = day(c.q.get("to") ?? c.body.to);
  if (from > to) bad("invalidExportDateRange");
  return { kind, range: { from, to: to + 86_400 } };
}

router.get<CleanupPreview>("/api/me/cleanup", async (c) => {
  const u = owner(c);
  const { kind, range } = cleanupSelection(c);
  await throttle(`cleanup-preview:${u.id}`, 60, 3600, "tooManyCleanupChecks");
  return cleanupPreview(u.id, kind, range);
});

router.post<ScrobblesDeleted>("/api/me/cleanup", async (c) => {
  const u = owner(c);
  const { kind, range } = cleanupSelection(c);
  await throttle(`cleanup-delete:${u.id}`, 20, 3600, "tooManyCleanupActions");
  const deleted = await deleteCleanupScrobbles(u.id, kind, range);
  if (deleted) listeningChanged(u.id, "scrobbles");
  return { deleted, receipt: null };
});

const CSV_HEAD = "artist,album,track,timestamp";

router.get("/api/me/archive", async (c) => {
  const u = owner(c);
  await throttle(`account-archive:${u.id}`, 10, 3600, "tooManyDataDownloads");
  return Response.json(await accountArchive(u.id), {
    headers: {
      "Content-Disposition": `attachment; filename="${u.username}-account-archive.json"`,
      "Cache-Control": "private, no-store",
    },
  });
});

function exportDay(value: string | null) {
  if (value === null || value === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) bad("invalidExportDate");
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) bad("invalidExportDate");
  return date.getTime() / 1000;
}

router.get("/api/me/export", async (c) => {
  const u = need(c);
  const loved = c.q.get("what") === "loved";
  const csv = c.q.get("format") === "csv";
  const from = loved ? undefined : exportDay(c.q.get("from"));
  const through = loved ? undefined : exportDay(c.q.get("to"));
  if (from !== undefined && through !== undefined && from > through) bad("invalidExportDateRange");
  const artist = loved ? undefined : c.q.get("artist")?.trim();
  if (artist && (artist.length > 255 || artist.includes("\0"))) bad("invalidText");
  await throttle(`export:${u.id}`, 10, 3600, "tooManyDataDownloads");
  const before = through === undefined ? undefined : through + 86_400;
  const batches = loved ? exportLoved(u.id) : exportScrobbles(u.id, { from, before, artist });
  // a leading = + - @ or control character would make a spreadsheet evaluate the cell
  const quoted = (v: string | number | null) => {
    const s = typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v ?? "");
    return `"${s.replace(/"/g, '""')}"`;
  };
  const line = (r: ExportRow) =>
    csv ? [r.artist, r.album, r.track, r.timestamp].map(quoted).join(",") : JSON.stringify(r);
  // streamed a batch at a time, so a large history never sits in memory whole
  let started = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      const next = await batches.next();
      if (next.done) {
        const tail = csv ? (started ? "\n" : `${CSV_HEAD}\n`) : started ? "\n]\n" : "[]\n";
        out.enqueue(encoder.encode(tail));
        out.close();
        return;
      }
      const head = csv ? (started ? "\n" : `${CSV_HEAD}\n`) : started ? ",\n" : "[\n";
      started = true;
      out.enqueue(encoder.encode(head + next.value.map(line).join(csv ? "\n" : ",\n")));
    },
    async cancel() {
      await batches.return(undefined);
    },
  });
  const filename = `${u.username}-${loved ? "loved" : "scrobbles"}.${csv ? "csv" : "json"}`;
  return new Response(body, {
    headers: {
      "Content-Type": csv ? "text/csv; charset=utf-8" : "application/json",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
    },
  });
});
