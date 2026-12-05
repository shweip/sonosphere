export type SpotifyLink = {
  account: { id: string; name: string };
  clientId: string;
  connectedAt: number;
  lastImport: number | null;
  lastSyncSuccess: number | null;
  lastSyncError: number | null;
  imported: number;
  broken: string | null;
  playback: boolean;
  restingUntil: number | null;
};

export type SpotifyStatus = { enabled: false } | { enabled: true; redirectUri: string; link: SpotifyLink | null };
export type SpotifyConnectBody = { clientId: string; playback?: boolean };
export type SpotifyConnect = { url: string };
export type SpotifyPlayerToken = { token: string | null; expiresAt: number };
export type SpotifySynced = { imported: number | null; link: SpotifyLink };
export type SpotifyCheckResult =
  | "checking"
  | "success"
  | "cooldown"
  | "budget"
  | "quotaStoreUnavailable"
  | "rateLimited"
  | "unavailable"
  | "revoked"
  | "timeout"
  | "failed"
  | "superseded";
export type SpotifyCheck = {
  at: number;
  result: SpotifyCheckResult;
  baseSeconds: number | null;
  pace: number | null;
};
export type SpotifyQuota = {
  window: "burst" | "day";
  used: number | null;
  ceiling: number | null;
  budget: number | null;
  resetAt: number;
  lastRefusal: number | null;
};
export type SpotifyDiagnostics = {
  capturedAt: number;
  state: "scheduled" | "due" | "cooldown" | "budget" | "broken" | "banned";
  recentDue: number | null;
  playingDue: number | null;
  lastActive: number | null;
  lastSuccess: number | null;
  lastImport: number | null;
  worker: { at: number; state: "running" | "complete" | "failed" } | null;
  workerNext: number | null;
  checks: Record<"recent" | "playing", SpotifyCheck | null>;
  quotas: Record<"player" | "catalogue", { restUntil: number | null; windows: SpotifyQuota[] }>;
  paging: boolean;
};
export type SpotifyPlaying = {
  track: string;
  artist: string;
  progressMs: number;
  durationMs: number;
  playing: boolean;
  ageMs: number;
  spreadMs: number;
};
export type SpotifyNow = { connected: boolean; playing: SpotifyPlaying | null };
