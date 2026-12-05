import { invalidateSessionViewer } from "../auth/session";
import { requireItem, requireTrack } from "../catalog/service";
import { need } from "../guards";
import { bad, int, missing, oneOf, Router, throttle, type Ctx } from "../http";
import { requestLocale } from "../i18n";
import { listeningChanged } from "../realtime";
import { clean, now } from "../util";
import * as repo from "./repo";
import { undoReceipt } from "./receipts";
import { editScrobble, editScrobbles, importLoved, scrobbleMany, setNowPlaying, type ScrobbleInput } from "./service";
import type { Ok } from "../../shared/auth";
import type {
  CorrectionScopePreview,
  Loved,
  LovedImported,
  ScrobbleEdited,
  ScrobbleResponse,
  ScrobblePause,
  ScrobblesDeleted,
} from "../../shared/listening";
import { SCROBBLE_PAUSES } from "../../shared/listening";

export const router = new Router();

const SCOPES = ["track", "album", "artist"] as const;
const asInput = (v: unknown): ScrobbleInput => (typeof v === "object" && v !== null ? v : {});
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

async function ownScrobble(c: Ctx) {
  const id = int(c.params[0]);
  const found = id === null ? null : await repo.findScrobble(need(c).id, id);
  return found ?? missing("scrobbleNotFound");
}

router.post<ScrobbleResponse>("/api/scrobble", async (c) => {
  const u = need(c);
  await throttle(`scrobble-web:${u.id}`, 200, 3600, "tooManyScrobblesFromWebsite");
  const list: unknown[] = Array.isArray(c.body.tracks) ? c.body.tracks : [c.body];
  if (list.length > 500) bad("tooManyScrobblesPerRequest");
  const inputs = list.map(asInput);
  // "import" is kept for the import jobs, whose timing is not checked
  const source = clean(c.body.source, 20).replace(/^import$/, "web") || "web";
  const results = await scrobbleMany(u.id, inputs, source, requestLocale(c.req));
  const details: ScrobbleResponse["details"] = [];
  let accepted = 0;
  results.forEach((r, i) => {
    if (r.accepted) accepted++;
    else if (details.length < 20)
      details.push({ artist: inputs[i]?.artist, track: inputs[i]?.track, reason: r.reason });
  });
  return { accepted, ignored: list.length - accepted, details };
});

router.post<Ok>("/api/nowplaying", async (c) => {
  const u = need(c);
  if (c.body.stop) await repo.clearNowPlaying(u.id);
  else if (!(await setNowPlaying(u.id, c.body))) bad("artistTrackRequired");
  return { ok: true };
});

const PAUSES = Object.keys(SCROBBLE_PAUSES) as (keyof typeof SCROBBLE_PAUSES)[];

/** `pause` names a length from SCROBBLE_PAUSES, or is null to scrobble again. */
router.post<ScrobblePause>("/api/me/scrobble-pause", async (c) => {
  const u = need(c);
  const pause = c.body.pause === null ? null : (oneOf(c.body.pause, PAUSES) ?? bad("pickPauseLength"));
  const seconds = pause && SCROBBLE_PAUSES[pause];
  const until = pause === null ? null : seconds && now() + seconds;
  await repo.pauseScrobbles(u.id, until);
  if (until !== null) await repo.clearNowPlaying(u.id);
  invalidateSessionViewer(u.id);
  return { scrobblesPausedUntil: until };
});

router.delete<Ok>("/api/scrobble/:id", async (c) => {
  const u = need(c);
  const id = int(c.params[0]);
  if (id === null || !(await repo.deleteScrobble(u.id, id))) missing("scrobbleNotFound");
  listeningChanged(u.id, "scrobbles");
  return { ok: true };
});

router.get<CorrectionScopePreview>("/api/scrobble/:id/scope", async (c) =>
  repo.correctionScopePreview(await ownScrobble(c))
);

router.patch<ScrobbleEdited>("/api/scrobble/:id", async (c) => {
  const s = await ownScrobble(c);
  const scope = oneOf(c.body.scope, SCOPES);
  // with a scope, the same correction goes to every play sharing this one's track, album or artist
  if (scope) {
    const result = await editScrobbles(s, scope, c.body);
    listeningChanged(s.userId, "scrobbles");
    return { ok: true, ...result };
  }
  await editScrobble(s.id, c.body);
  listeningChanged(s.userId, "scrobbles");
  return { ok: true, changed: 1 };
});

router.post<ScrobblesDeleted>("/api/scrobbles/delete", async (c) => {
  const u = need(c);
  const ids = (Array.isArray(c.body.ids) ? c.body.ids : [])
    .map(int)
    .filter((id): id is number => id !== null && id > 0 && id <= 2147483647)
    .slice(0, 1000);
  if (!ids.length) bad("pickLeastOneScrobble");
  const result = await repo.deleteScrobbles(u.id, ids);
  if (result.deleted) listeningChanged(u.id, "scrobbles");
  return result;
});

router.post<ScrobblesDeleted>("/api/scrobbles/delete-by", async (c) => {
  const u = need(c);
  const scope = oneOf(c.body.scope, SCOPES) ?? bad("chooseWhatRemoveScrobbles");
  const item = await requireItem(scope, c.body.id, [scope]);
  const result = await repo.deleteScrobblesBy(u.id, scope, item.row.id);
  if (result.deleted) listeningChanged(u.id, "scrobbles");
  return result;
});

router.post<Ok>("/api/scrobbles/undo", async (c) => {
  const u = need(c);
  const id = c.body.id;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return missing("scrobbleUndoUnavailable");
  await undoReceipt(u.id, id);
  listeningChanged(u.id, "scrobbles");
  return { ok: true };
});

router.post<LovedImported>("/api/love/import", async (c) => {
  const u = need(c);
  const list: unknown[] = Array.isArray(c.body.tracks) ? c.body.tracks : [];
  if (list.length > 5000) bad("tooManyLovesPerRequest");
  const accepted = await importLoved(u.id, list);
  return { accepted, ignored: list.length - accepted };
});

router.post<Loved>("/api/love", async (c) => {
  const u = need(c);
  const loved = c.body.loved !== false;
  const track = c.body.trackId
    ? (await requireItem("track", c.body.trackId, ["track"])).row
    : await requireTrack(text(c.body.artist), text(c.body.track));
  await repo.setLoved(u.id, track.id, loved);
  return { loved };
});
