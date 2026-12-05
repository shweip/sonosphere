import {
  pgTable,
  integer,
  bigint,
  boolean,
  text,
  customType,
  primaryKey,
  index,
  uniqueIndex,
  unique,
  real,
  jsonb,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { PresenceActivityType, PresenceDetails, PresenceImage, PresenceLayout } from "../../shared/discord";
import type { ImportRejection, ImportRow } from "../../shared/imports";
import type { UsernameFont } from "../../shared/username-fonts";
import { imageTextRefs } from "./image-refs";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const big = (name: string) => bigint(name, { mode: "number" });

export const accessRoles = pgTable("access_roles", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  name: text().notNull().unique(),
  system: text().unique(),
  badgeId: integer("badge_id").references((): AnyPgColumn => userLabels.id, { onDelete: "set null" }),
  tagLimit: integer("tag_limit"),
  imageLimit: integer("image_limit"),
  imageUploadMb: integer("image_upload_mb"),
});

export const accessRolePermissions = pgTable(
  "access_role_permissions",
  {
    roleId: integer("role_id")
      .notNull()
      .references(() => accessRoles.id, { onDelete: "cascade" }),
    permission: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permission] })]
);

export const accessRoleParents = pgTable(
  "access_role_parents",
  {
    roleId: integer("role_id")
      .notNull()
      .references(() => accessRoles.id, { onDelete: "cascade" }),
    parentId: integer("parent_id")
      .notNull()
      .references(() => accessRoles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.parentId] })]
);

export const accessUserRoles = pgTable(
  "access_user_roles",
  {
    userId: integer("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    roleId: integer("role_id")
      .notNull()
      .references(() => accessRoles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleId] })]
);

export const accessUserPermissions = pgTable(
  "access_user_permissions",
  {
    userId: integer("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    permission: text().notNull(),
    allow: boolean().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.permission] })]
);

export const accessOwners = pgTable("access_owners", {
  userId: integer("user_id")
    .primaryKey()
    .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
});

// a real, cascading foreign key for one kind of a polymorphic type/id pair (a shout on an artist, a tag on a track)
const kindRef = (typeCol: string, idCol: string, kind: string, target: () => AnyPgColumn) =>
  integer(`${kind}_ref`)
    .generatedAlwaysAs(sql.raw(`CASE WHEN ${typeCol} = '${kind}' THEN ${idCol} END`))
    .references(target, { onDelete: "cascade" });
const kindIndexes = (table: string, cols: Record<string, AnyPgColumn>) =>
  Object.entries(cols).map(([k, c]) => index(`${table}_${k}_ref`).on(c).where(sql`${c} IS NOT NULL`));

// files live in object storage at `<key>.webp` and `<key>-s.webp`; `size` is both together in bytes
export const images = pgTable(
  "images",
  {
    // random, so links to pictures cannot be counted through
    id: text().primaryKey().default(sql`replace(gen_random_uuid()::text, '-', '')`),
    mime: text().notNull(),
    data: bytea(),
    key: text(),
    largeEtag: text("large_etag"),
    smallEtag: text("small_etag"),
    // hotlinked from elsewhere (an artist photo on Spotify's servers) instead of our storage
    url: text(),
    size: integer().notNull().default(0),
    width: integer(),
    height: integer(),
    uploaderId: integer("uploader_id"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("images_uploader").on(table.uploaderId)]
);

export const imageObjectDeletes = pgTable(
  "image_object_deletes",
  {
    key: text().primaryKey(),
    nextAt: integer("next_at").notNull(),
  },
  (table) => [index("image_object_deletes_due").on(table.nextAt, table.key)]
);

export const siteStorage = pgTable("site_storage", {
  id: integer().primaryKey(),
  used: big("used").notNull().default(0),
});

export const userImageStorage = pgTable("user_image_storage", {
  userId: integer("user_id").primaryKey(),
  used: big("used").notNull(),
});

export const users = pgTable(
  "users",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    username: text().notNull(),
    usernameFont: text("username_font").$type<UsernameFont>().default("default").notNull(),
    profileAccent: text("profile_accent"),
    profileAccentEnd: text("profile_accent_end"),
    usernameNorm: text("username_norm").notNull().unique(),
    usernameChangeAfter: integer("username_change_after").default(0).notNull(),
    email: text().notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    realname: text().default("").notNull(),
    pronouns: text().default("").notNull(),
    about: text().default("").notNull(),
    country: text().default("").notNull(),
    countryCode: text("country_code").default("").notNull(),
    profileLinks: text("profile_links").default("[]").notNull(),
    badgeOrder: integer("badge_order").array().default([]).notNull(),
    imageId: text("image_id").references(() => images.id, { onDelete: "set null" }),
    bannerId: text("banner_id").references(() => images.id, { onDelete: "set null" }),
    hideRecent: boolean("hide_recent").default(false).notNull(),
    privateListening: boolean("private_listening").default(false).notNull(),
    // 0 pauses until turned back on
    scrobblesPausedUntil: integer("scrobbles_paused_until"),
    shoutsEnabled: boolean("shouts_enabled").default(true).notNull(),
    showCosmetics: boolean("show_cosmetics").default(true).notNull(),
    useProfileTheme: boolean("use_profile_theme").default(false).notNull(),
    notifyPopups: boolean("notify_popups").default(true).notNull(),
    unreadNotifications: integer("unread_notifications").default(0).notNull(),
    seenCountry: text("seen_country"),
    seenRegion: text("seen_region"),
    seenAt: integer("seen_at"),
    registeredAt: integer("registered_at").notNull(),
    isAdmin: boolean("is_admin").default(false).notNull(),
    suspended: boolean().default(false).notNull(),
    role: text().default("user").notNull(),
    banned: boolean().default(false).notNull(),
    bannedAt: integer("banned_at"),
    banReason: text("ban_reason").default("").notNull(),
    dmPolicy: text("dm_policy").default("requests").notNull(),
    dmMuted: boolean("dm_muted").default(false).notNull(),
    emailVerifiedAt: integer("email_verified_at"),
    purgeWarnedAt: integer("purge_warned_at"),
    // "instant", "daily", "weekly" or "off"
    emailNotify: text("email_notify").default("instant").notNull(),
    // comma separated
    emailMuted: text("email_muted").default("").notNull(),
    // "light", "system" or "dark"
    theme: text().default("system").notNull(),
    // "" follows the browser
    locale: text().default("").notNull(),
    playbackOrder: text("playback_source").default("youtube").notNull(),
    digestAt: integer("digest_at"),
  },
  (table) => [
    index("users_username_trgm").using("gin", table.usernameNorm.op("gin_trgm_ops")),
    index("users_about_image_refs").using("gin", imageTextRefs(table.about)),
    index("users_realname_trgm").using("gin", sql`lower(${table.realname}) gin_trgm_ops`),
    index("users_about_trgm").using("gin", table.about.op("gin_trgm_ops")),
    index("users_country_code")
      .on(table.countryCode)
      .where(sql`${table.privateListening} = false and ${table.banned} = false`),
    index("users_digest_due")
      .on(table.digestAt, table.id)
      .where(
        sql`${table.emailNotify} in ('daily', 'weekly') and ${table.emailVerifiedAt} is not null and ${table.banned} = false and ${table.email} not like '%.invalid'`
      ),
  ]
);

export const userTotp = pgTable("user_totp", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  secret: text().notNull(),
  recovery: text().notNull(),
  lastStep: integer("last_step").notNull(),
});

export const userLabels = pgTable("user_labels", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  text: text().notNull(),
  icon: text().notNull(),
  color: text().notNull(),
});
export const userLabelAssignments = pgTable(
  "user_label_assignments",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    labelId: integer("label_id")
      .notNull()
      .references(() => userLabels.id, { onDelete: "cascade" }),
    position: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.labelId] })]
);

export const emailTokens = pgTable(
  "email_tokens",
  {
    hash: text().primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    email: text().notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("email_tokens_user").on(t.userId, t.kind)]
);

export const outbox = pgTable(
  "outbox",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    to: text().notNull(),
    subject: text().notNull(),
    text: text().notNull(),
    html: text().notNull(),
    attempts: integer().default(0).notNull(),
    nextAt: integer("next_at").notNull(),
    error: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
    token: text(),
    // the same Message-ID on every try, so a resend after a lost delete is recognisable
    messageId: text("message_id").default(sql`gen_random_uuid()`).notNull(),
  },
  (t) => [index("outbox_next").on(t.nextAt)]
);

// token is in each email's logo image and link, so loading or clicking it marks the email seen
export const mailLog = pgTable(
  "mail_log",
  {
    token: text().primaryKey(),
    to: text().notNull(),
    subject: text().notNull(),
    queuedAt: integer("queued_at").notNull(),
    sentAt: integer("sent_at"),
    deliveredAt: integer("delivered_at"),
    openedAt: integer("opened_at"),
    clickedAt: integer("clicked_at"),
    opens: integer().default(0).notNull(),
  },
  (t) => [index("mail_log_queued").on(t.queuedAt), index("mail_log_delivered").on(t.deliveredAt)]
);

export const oauthAccounts = pgTable(
  "oauth_accounts",
  {
    provider: text().notNull(),
    subject: text().notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.subject], name: "oauth_accounts_provider_subject_pk" }),
    unique("oauth_accounts_user_provider").on(table.userId, table.provider),
  ]
);

// A row means the account was created from the inviter's invite link.
export const invites = pgTable(
  "invites",
  {
    userId: integer("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    inviterId: integer("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("invites_inviter").on(table.inviterId)]
);

export const inviteTokens = pgTable(
  "invite_tokens",
  {
    hash: text().primaryKey(),
    inviterId: integer("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("invite_tokens_expiry").on(table.expiresAt)]
);

// tokens are stored as SHA-256 digests, so a copy of the database cannot be used to sign in
export const sessions = pgTable(
  "sessions",
  {
    token: text().primaryKey(),
    id: text().notNull().unique().default(sql`replace(gen_random_uuid()::text, '-', '')`),
    userAgent: text("user_agent").notNull().default(""),
    ip: text().notNull().default(""),
    lastSeenAt: integer("last_seen_at").notNull().default(0),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("sessions_user").on(table.userId)]
);

export const userIps = pgTable(
  "user_ips",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ip: text().notNull(),
    firstAt: integer("first_at").notNull(),
    lastAt: integer("last_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.ip] }), index("user_ips_ip").on(t.ip), index("user_ips_last").on(t.lastAt)]
);

// No foreign key, so a ban still holds after the account is deleted.
export const banMarks = pgTable(
  "ban_marks",
  {
    userId: integer("user_id").notNull(),
    kind: text().$type<"email" | "ip">().notNull(),
    value: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind, t.value] }), index("ban_marks_value").on(t.kind, t.value)]
);

export const artists = pgTable(
  "artists",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    name: text().notNull(),
    nameNorm: text("name_norm").notNull().unique(),
    // MusicBrainz's comment ("Japanese heavy metal band") on another artist of a name, which is then in brackets after it
    disambig: text().default("").notNull(),
    imageId: text("image_id").references(() => images.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    baseListeners: big("base_listeners").default(0).notNull(),
    localListeners: big("local_listeners").default(0).notNull(),
    basePlaycount: big("base_playcount").default(0).notNull(),
    mbid: text(),
    spotifyId: text("spotify_id"),
    metaAt: integer("meta_at"),
    // a lookup in progress; it lapses on its own if the worker dies
    metaClaimedAt: integer("meta_claimed_at"),
    // Spotify is asked once, never again after a real answer
    spAt: integer("sp_at"),
    // Wikidata is asked again after a month: photos get added there
    wdAt: integer("wd_at"),
    // the release radar refreshes the discography of artists people listen to, so new albums show up
    discogAt: integer("discog_at"),
  },
  (t) => [
    index("artists_name_trgm").using("gin", t.nameNorm.op("gin_trgm_ops")),
    uniqueIndex("artists_mbid_unique").on(t.mbid).where(sql`${t.mbid} IS NOT NULL`),
    index("artists_spotify_due")
      .on(t.id)
      .where(sql`${t.imageId} IS NULL AND ${t.spAt} IS NULL AND ${t.metaAt} IS NOT NULL
        AND (${t.mbid} IS NULL OR ${t.wdAt} IS NOT NULL)`),
  ]
);

export const artistMbidConflicts = pgTable("artist_mbid_conflicts", {
  artistId: integer("artist_id")
    .primaryKey()
    .references(() => artists.id, { onDelete: "cascade" }),
  mbid: text().notNull(),
});

// artist pictures from a copy of Spotify's catalogue, loaded by hand and left out of backups
export const spotifyArtistPics = pgTable(
  "spotify_artist_pics",
  {
    spotifyId: text("spotify_id").primaryKey(),
    nameNorm: text("name_norm").notNull(),
    followers: integer().notNull(),
    url: text().notNull(),
    width: integer(),
    height: integer(),
  },
  (t) => [index("spotify_artist_pics_name").on(t.nameNorm, t.followers)]
);

export const albums = pgTable(
  "albums",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    title: text().notNull(),
    titleNorm: text("title_norm").notNull(),
    releaseDate: text("release_date"),
    imageId: text("image_id").references(() => images.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    baseListeners: big("base_listeners").default(0).notNull(),
    localListeners: big("local_listeners").default(0).notNull(),
    basePlaycount: big("base_playcount").default(0).notNull(),
    // the MusicBrainz release group
    mbid: text(),
    // its MusicBrainz primary type in lower case ("album", "single", "ep"), empty when it has none
    releaseType: text("release_type"),
    // set once an admin edits the track list, so scrobbles no longer add to it
    tracklistLocked: boolean("tracklist_locked").default(false).notNull(),
    metaAt: integer("meta_at"),
    // a lookup in progress; it lapses on its own if the worker dies
    metaClaimedAt: integer("meta_claimed_at"),
    coverAt: integer("cover_at"),
    spAt: integer("sp_at"),
    lfAt: integer("lf_at"),
    // when the artist's fans were told it came out
    announcedAt: integer("announced_at"),
  },
  (t) => [
    unique().on(t.artistId, t.titleNorm),
    index("albums_title_trgm").using("gin", t.titleNorm.op("gin_trgm_ops")),
    index("albums_artist_child_id").on(t.artistId, t.id),
    index("albums_artist_release_date")
      .on(t.artistId, t.releaseDate.desc(), t.id.desc())
      .where(sql`${t.releaseDate} is not null`),
    index("albums_release_date").on(t.releaseDate).where(sql`${t.releaseDate} is not null`),
    index("albums_spotify_due")
      .on(t.id)
      .where(sql`${t.imageId} IS NULL AND ${t.spAt} IS NULL
        AND (${t.coverAt} IS NOT NULL OR (${t.mbid} IS NULL AND ${t.metaAt} IS NOT NULL))`),
    index("albums_lastfm_due")
      .on(t.id)
      .where(sql`${t.imageId} IS NULL AND ${t.lfAt} IS NULL
        AND (${t.coverAt} IS NOT NULL OR (${t.mbid} IS NULL AND ${t.metaAt} IS NOT NULL))`),
  ]
);

// Community-supplied pictures for an artist or album. `artists.image_id` / `albums.image_id` cache the winner.
export const catalogueImages = pgTable(
  "catalogue_images",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    imageId: text("image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    uploaderId: integer("uploader_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    score: integer().notNull().default(0),
    up: integer().notNull().default(0),
    down: integer().notNull().default(0),
    artistRef: kindRef("item_type", "item_id", "artist", () => artists.id),
    albumRef: kindRef("item_type", "item_id", "album", () => albums.id),
  },
  (table) => [
    uniqueIndex("catalogue_images_unique").on(table.itemType, table.itemId, table.imageId),
    index("catalogue_images_item").on(table.itemType, table.itemId, table.createdAt),
    ...kindIndexes("catalogue_images", { artist: table.artistRef, album: table.albumRef }),
  ]
);

export const catalogueImageVotes = pgTable(
  "catalogue_image_votes",
  {
    entryId: integer("entry_id")
      .notNull()
      .references(() => catalogueImages.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    value: integer().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.entryId, table.userId], name: "catalogue_image_votes_entry_user_pk" }),
    index("catalogue_image_votes_user").on(table.userId),
  ]
);

// a name an album was merged away under, so scrobbles naming it land on the album it went into
export const albumFolds = pgTable(
  "album_folds",
  {
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    titleNorm: text("title_norm").notNull(),
    albumId: integer("album_id")
      .notNull()
      .references(() => albums.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.artistId, table.titleNorm] }), index("album_folds_album").on(table.albumId)]
);

// where a merged-away artist, album or track went, so short links to it still resolve
export const catalogueMoves = pgTable(
  "catalogue_moves",
  {
    kind: text().notNull(),
    fromId: integer("from_id").notNull(),
    toId: integer("to_id").notNull(),
    movedAt: integer("moved_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.fromId] }),
    index("catalogue_moves_to").on(table.kind, table.toId),
  ]
);

export const tracks = pgTable(
  "tracks",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    title: text().notNull(),
    titleNorm: text("title_norm").notNull(),
    duration: integer().default(0).notNull(),
    albumId: integer("album_id").references(() => albums.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    baseListeners: big("base_listeners").default(0).notNull(),
    localListeners: big("local_listeners").default(0).notNull(),
    localPlaycount: big("local_playcount").default(0).notNull(),
    basePlaycount: big("base_playcount").default(0).notNull(),
    metaAt: integer("meta_at"),
    // a lookup in progress; it lapses on its own if the worker dies
    metaClaimedAt: integer("meta_claimed_at"),
    spAt: integer("sp_at"),
    lfAt: integer("lf_at"),
  },
  (t) => [
    unique().on(t.artistId, t.titleNorm),
    index("tracks_title_trgm").using("gin", t.titleNorm.op("gin_trgm_ops")),
    index("tracks_artist_child_id").on(t.artistId, t.id),
    index("tracks_album").on(t.albumId),
    index("tracks_spotify_due")
      .on(t.id)
      .where(sql`${t.spAt} IS NULL AND ${t.metaAt} IS NOT NULL AND (${t.albumId} IS NULL OR ${t.duration} = 0)`),
    index("tracks_lastfm_due")
      .on(t.id)
      .where(sql`${t.lfAt} IS NULL AND ${t.metaAt} IS NOT NULL AND (${t.albumId} IS NULL OR ${t.duration} = 0)`),
  ]
);

// MusicBrainz recording ids that ListenBrainz clients sent with a play of the track
export const recordingMbids = pgTable(
  "recording_mbids",
  {
    mbid: text().primaryKey(),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
  },
  (table) => [index("recording_mbids_track").on(table.trackId)]
);

// the other artists credited on a track ("feat. Camellia", "& Ecco2K"); the first one stays on the track itself
export const trackArtists = pgTable(
  "track_artists",
  {
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    position: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.trackId, table.artistId], name: "track_artists_track_id_artist_id_pk" }),
    index("track_artists_artist").on(table.artistId),
  ]
);

export const albumTracks = pgTable(
  "album_tracks",
  {
    albumId: integer("album_id")
      .notNull()
      .references(() => albums.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    position: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.albumId, table.trackId], name: "album_tracks_album_id_track_id_pk" }),
    index("album_tracks_track").on(table.trackId),
  ]
);

export const scrobbles = pgTable(
  "scrobbles",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    albumId: integer("album_id").references(() => albums.id, { onDelete: "set null" }),
    playedAt: integer("played_at").notNull(),
    source: text().default("web").notNull(),
    // the names as the player sent them, so a correction or a merge never loses what was played
    sentArtist: text("sent_artist"),
    sentTrack: text("sent_track"),
    sentAlbum: text("sent_album"),
  },
  (table) => [
    index("scrobbles_user_artist").on(table.userId, table.artistId, table.playedAt),
    index("scrobbles_user_album_time")
      .on(table.userId, table.albumId, table.playedAt, table.id)
      .where(sql`${table.albumId} is not null`),
    index("scrobbles_time").on(table.playedAt, table.id),
    index("scrobbles_album").on(table.albumId, table.playedAt),
    index("scrobbles_track").on(table.trackId, table.playedAt),
    index("scrobbles_artist").on(table.artistId, table.playedAt),
    index("scrobbles_user_time").on(table.userId, table.playedAt, table.id),
    unique().on(table.userId, table.trackId, table.playedAt),
  ]
);

export const scrobbleReceipts = pgTable(
  "scrobble_receipts",
  {
    id: text().primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: big("expires_at").notNull(),
  },
  (t) => [index("scrobble_receipts_expiry").on(t.expiresAt), index("scrobble_receipts_user").on(t.userId)]
);

export const scrobbleReceiptRows = pgTable(
  "scrobble_receipt_rows",
  {
    receiptId: text("receipt_id")
      .notNull()
      .references(() => scrobbleReceipts.id, { onDelete: "cascade" }),
    scrobbleId: integer("scrobble_id").notNull(),
    original: jsonb().notNull(),
    editedVersion: text("edited_version"),
  },
  (t) => [primaryKey({ columns: [t.receiptId, t.scrobbleId] })]
);

export const userLastScrobbles = pgTable("user_last_scrobbles", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  scrobbleId: integer("scrobble_id").notNull(),
  trackId: integer("track_id").notNull(),
  artistId: integer("artist_id").notNull(),
  playedAt: integer("played_at").notNull(),
});

export const nowPlaying = pgTable(
  "now_playing",
  {
    userId: integer("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    albumId: integer("album_id"),
    startedAt: integer("started_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("now_playing_expires").on(table.expiresAt)]
);

export const lovedTracks = pgTable(
  "loved_tracks",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.trackId], name: "loved_tracks_user_id_track_id_pk" }),
    index("loved_tracks_track_time").on(table.trackId, table.createdAt),
    index("loved_tracks_user_created_track").on(table.userId, table.createdAt, table.trackId),
    index("loved_tracks_created_user").on(table.createdAt, table.userId),
  ]
);

// "not interested" on a recommended artist, album or track; artist_id is the item's artist
export const recDislikes = pgTable(
  "rec_dislikes",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    itemId: integer("item_id").notNull(),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.kind, table.itemId], name: "rec_dislikes_user_id_kind_item_id_pk" }),
  ]
);

export const tags = pgTable(
  "tags",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    name: text().notNull(),
    useCount: big("use_count").default(0).notNull(),
    taggers: big("taggers").default(0).notNull(),
    nameNorm: text("name_norm").notNull().unique(),
  },
  (table) => [
    index("tags_name_trgm").using("gin", table.nameNorm.op("gin_trgm_ops")),
    index("tags_popular").on(table.useCount.desc(), table.name),
    index("tags_chart").on(table.useCount.desc(), table.id).where(sql`${table.useCount} > 0`),
  ]
);

export const taggings = pgTable(
  "taggings",
  {
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    tagId: integer("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    createdAt: integer("created_at").notNull(),
    weight: integer().default(1).notNull(),
    artistRef: kindRef("item_type", "item_id", "artist", () => artists.id),
    albumRef: kindRef("item_type", "item_id", "album", () => albums.id),
    trackRef: kindRef("item_type", "item_id", "track", () => tracks.id),
  },
  (table) => [
    index("taggings_tag").on(table.tagId, table.itemType),
    index("taggings_item").on(table.itemType, table.itemId),
    index("taggings_user_tag").on(table.userId, table.tagId, table.createdAt.desc(), table.itemType, table.itemId),
    index("taggings_user_item").on(table.userId, table.itemType, table.itemId),
    index("taggings_user_recent")
      .on(table.userId, table.createdAt.desc(), table.tagId.desc())
      .where(sql`${table.userId} IS NOT NULL`),
    uniqueIndex("taggings_unique").on(sql`COALESCE(${table.userId}, 0)`, table.tagId, table.itemType, table.itemId),
    ...kindIndexes("taggings", { artist: table.artistRef, album: table.albumRef, track: table.trackRef }),
  ]
);

export const wikis = pgTable(
  "wikis",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    content: text().notNull(),
    authorId: integer("author_id").references(() => users.id, { onDelete: "set null" }),
    version: integer().notNull(),
    createdAt: integer("created_at").notNull(),
    artistRef: kindRef("item_type", "item_id", "artist", () => artists.id),
    albumRef: kindRef("item_type", "item_id", "album", () => albums.id),
    trackRef: kindRef("item_type", "item_id", "track", () => tracks.id),
    tagRef: kindRef("item_type", "item_id", "tag", () => tags.id),
  },
  (table) => [
    uniqueIndex("wikis_item").on(table.itemType, table.itemId, table.version),
    index("wikis_content_trgm").using("gin", table.content.op("gin_trgm_ops")),
    ...kindIndexes("wikis", {
      artist: table.artistRef,
      album: table.albumRef,
      track: table.trackRef,
      tag: table.tagRef,
    }),
  ]
);

// The next version number for each wiki, so deleting a revision never allows its number to be reused.
export const wikiVersions = pgTable(
  "wiki_versions",
  {
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    version: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemType, table.itemId] })]
);

export const cosmetics = pgTable("cosmetics", {
  id: text().primaryKey(),
  name: text().notNull(),
  slot: text().notNull(),
  description: text().notNull(),
  variants: text(),
  enabled: boolean().default(true).notNull(),
});
export const userCosmetics = pgTable(
  "user_cosmetics",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cosmeticId: text("cosmetic_id")
      .notNull()
      .references(() => cosmetics.id),
    grantedAt: integer("granted_at").notNull(),
    grantedBy: integer("granted_by").references(() => users.id, { onDelete: "set null" }),
    note: text(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.cosmeticId] })]
);
export const userEquipped = pgTable(
  "user_equipped",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slot: text().notNull(),
    cosmeticId: text("cosmetic_id")
      .notNull()
      .references(() => cosmetics.id),
    options: text().notNull().default("{}"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.slot] })]
);
export const cosmeticAudit = pgTable("cosmetic_audit", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  at: integer().notNull(),
  adminId: integer("admin_id").references(() => users.id, { onDelete: "set null" }),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  cosmeticId: text("cosmetic_id").notNull(),
  action: text().notNull(),
  note: text(),
});

export const shouts = pgTable(
  "shouts",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    authorId: integer("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(),
    targetId: integer("target_id").notNull(),
    body: text().notNull(),
    parentId: integer("parent_id").references((): AnyPgColumn => shouts.id, { onDelete: "cascade" }),
    deleted: boolean().default(false).notNull(),
    createdAt: integer("created_at").notNull(),
    editedAt: integer("edited_at"),
    artistRef: kindRef("target_type", "target_id", "artist", () => artists.id),
    albumRef: kindRef("target_type", "target_id", "album", () => albums.id),
    trackRef: kindRef("target_type", "target_id", "track", () => tracks.id),
    tagRef: kindRef("target_type", "target_id", "tag", () => tags.id),
    userRef: kindRef("target_type", "target_id", "user", (): AnyPgColumn => users.id),
    eventRef: kindRef("target_type", "target_id", "event", (): AnyPgColumn => events.id),
    journalRef: kindRef("target_type", "target_id", "journal", (): AnyPgColumn => journals.id),
    imageRef: kindRef("target_type", "target_id", "image", () => catalogueImages.id),
  },
  (table) => [
    index("shouts_target").on(table.targetType, table.targetId, table.createdAt),
    index("shouts_root_page")
      .on(table.targetType, table.targetId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.parentId} is null`),
    index("shouts_parent").on(table.parentId, table.createdAt, table.id),
    index("shouts_author_created").on(table.authorId, table.createdAt),
    index("shouts_body_trgm").using("gin", table.body.op("gin_trgm_ops")),
    ...kindIndexes("shouts", {
      artist: table.artistRef,
      album: table.albumRef,
      track: table.trackRef,
      tag: table.tagRef,
      user: table.userRef,
      event: table.eventRef,
      journal: table.journalRef,
      image: table.imageRef,
    }),
  ]
);

export const follows = pgTable(
  "follows",
  {
    followerId: integer("follower_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    followeeId: integer("followee_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("follows_followee").on(table.followeeId, table.createdAt.desc(), table.followerId),
    index("follows_following_page").on(table.followerId, table.createdAt.desc(), table.followeeId),
    primaryKey({ columns: [table.followerId, table.followeeId], name: "follows_follower_id_followee_id_pk" }),
  ]
);

export const similarArtists = pgTable(
  "similar_artists",
  {
    artistId: integer("artist_id").notNull(),
    similarId: integer("similar_id").notNull(),
    score: real().notNull(),
    source: text().default("computed").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.artistId, table.similarId], name: "similar_artists_artist_id_similar_id_pk" }),
    index("similar_artists_similar").on(table.similarId),
  ]
);

export const meta = pgTable("meta", {
  key: text().primaryKey(),
  value: text().notNull(),
});

// Bumped by each new owner of a worker lease; a write that checks an older generation is from a superseded owner.
export const leaseFences = pgTable("lease_fences", {
  name: text().primaryKey(),
  generation: integer().notNull(),
});

export const events = pgTable(
  "events",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    title: text().notNull(),
    venue: text().notNull(),
    city: text().notNull(),
    country: text().notNull(),
    startsAt: integer("starts_at").notNull(),
    // IANA zone of the venue; null when unknown
    timezone: text(),
    // false when only the date is known
    timeKnown: boolean("time_known").default(true).notNull(),
    description: text().default("").notNull(),
    url: text().default("").notNull(),
    creatorId: integer("creator_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    // "user", "musicbrainz" or "ticketmaster"
    source: text().default("user").notNull(),
    sourceId: text("source_id"),
    lat: real(),
    lon: real(),
  },
  (table) => [
    uniqueIndex("events_source").on(table.source, table.sourceId),
    index("events_starts").on(table.startsAt),
    index("events_venue_trgm").using("gin", table.venue.op("gin_trgm_ops")),
    index("events_city_trgm").using("gin", table.city.op("gin_trgm_ops")),
    index("events_coordinates")
      .on(table.lat, table.lon)
      .where(sql`${table.lat} IS NOT NULL AND ${table.lon} IS NOT NULL`),
  ]
);

export const eventArtists = pgTable(
  "event_artists",
  {
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    artistId: integer("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    position: integer().default(0).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.artistId], name: "event_artists_event_id_artist_id_pk" }),
    index("event_artists_artist_event").on(table.artistId, table.eventId),
    index("event_artists_event_position").on(table.eventId, table.position),
  ]
);

export const eventAttendance = pgTable(
  "event_attendance",
  {
    eventId: integer("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.userId], name: "event_attendance_event_id_user_id_pk" }),
    index("event_attendance_user").on(table.userId),
    index("event_attendance_event_status").on(table.eventId, table.status, table.createdAt),
  ]
);

export const eventCalendarFeeds = pgTable("event_calendar_feeds", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
});

export const playlists = pgTable(
  "playlists",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text().notNull(),
    description: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
    trackCount: integer("track_count").default(0).notNull(),
    copiedFromId: integer("copied_from_id").references((): AnyPgColumn => playlists.id, { onDelete: "set null" }),
  },
  (table) => [
    index("playlists_user").on(table.userId, table.createdAt),
    index("playlists_title_trgm").using("gin", table.title.op("gin_trgm_ops")),
    index("playlists_copied_from").on(table.copiedFromId),
  ]
);

export const playlistTracks = pgTable(
  "playlist_tracks",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    playlistId: integer("playlist_id")
      .notNull()
      .references(() => playlists.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (table) => [
    index("playlist_tracks_order").on(table.playlistId, table.position),
    index("playlist_tracks_track").on(table.trackId),
  ]
);

export const obsessions = pgTable(
  "obsessions",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: integer("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    comment: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("obsessions_user").on(table.userId, table.createdAt)]
);

export const notifications = pgTable(
  "notifications",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text().notNull(),
    actorId: integer("actor_id").references(() => users.id, { onDelete: "cascade" }),
    ownerId: integer("owner_id").references(() => users.id, { onDelete: "set null" }),
    data: text().default("{}").notNull(),
    read: boolean().default(false).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("notifications_user").on(table.userId, table.createdAt),
    index("notifications_user_type_actor_time").on(table.userId, table.type, table.actorId, table.createdAt),
    index("notifications_owner").on(table.ownerId).where(sql`${table.ownerId} is not null`),
    index("notifications_unread_user").on(table.userId).where(sql`${table.read} = false`),
  ]
);

export const apiApps = pgTable(
  "api_apps",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    // Null for built-in scrobbler applications managed by the service.
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    name: text().notNull(),
    description: text().default("").notNull(),
    apiKey: text("api_key").notNull().unique(),
    secret: text().notNull(),
    // empty when the app passes cb= each time
    callbackUrl: text("callback_url").default("").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("api_apps_user").on(table.userId)]
);

export const apiTokens = pgTable(
  "api_tokens",
  {
    token: text().primaryKey(),
    appId: integer("app_id")
      .notNull()
      .references(() => apiApps.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("api_tokens_created_at_idx").on(table.createdAt)]
);

// `token` and `key` hold digests too
export const apiSessions = pgTable(
  "api_sessions",
  {
    key: text().primaryKey(),
    appId: integer("app_id")
      .notNull()
      .references(() => apiApps.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at").default(0).notNull(),
    label: text().default("").notNull(),
  },
  (table) => [index("api_sessions_user").on(table.userId), index("api_sessions_last_used_at_idx").on(table.lastUsedAt)]
);

// the newest play an importer copied in from another service, for ListenBrainz's latest-import
export const listenImports = pgTable(
  "listen_imports",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    service: text().notNull(),
    ts: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.service] })]
);

export const videoCache = pgTable("video_cache", {
  key: text().primaryKey(),
  videoId: text("video_id"),
  fetchedAt: integer("fetched_at").notNull(),
});

// A relay listen is recorded here before forwarding; `ready` means ListenBrainz accepted it and the local copy is due.
export const relayMirrors = pgTable(
  "relay_mirrors",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    submission: jsonb().notNull(),
    createdAt: integer("created_at").notNull(),
    ready: boolean().default(false).notNull(),
    attempts: integer().default(0).notNull(),
    failedAt: integer("failed_at"),
    nextAt: integer("next_at").notNull(),
  },
  (table) => [index("relay_mirrors_due").on(table.ready, table.nextAt)]
);

// Accounts start on probation and leave it once they have earned enough trust. Without a cleared row an account is on probation.
export const userTrust = pgTable(
  "user_trust",
  {
    userId: integer("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    score: integer().default(0).notNull(),
    checkedAt: integer("checked_at"),
    clearedAt: integer("cleared_at"),
    clearedBy: integer("cleared_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    held: boolean().default(false).notNull(),
  },
  (table) => [
    index("user_trust_probation_due")
      .on(table.checkedAt, table.userId)
      .where(sql`${table.checkedAt} is not null and ${table.clearedAt} is null and not ${table.held}`),
  ]
);

export const blocks = pgTable(
  "blocks",
  {
    blockerId: integer("blocker_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    blockedId: integer("blocked_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.blockerId, table.blockedId], name: "blocks_blocker_id_blocked_id_pk" }),
    index("blocks_blocked").on(table.blockedId),
  ]
);

export const reports = pgTable(
  "reports",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    reporterId: integer("reporter_id").references(() => users.id, { onDelete: "set null" }),
    targetType: text("target_type").notNull(),
    targetId: integer("target_id").notNull(),
    reason: text().notNull(),
    detail: text().default("").notNull(),
    status: text().default("open").notNull(),
    outcome: text().default("").notNull(),
    snapshot: text().default("{}").notNull(),
    resolvedBy: integer("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: integer("resolved_at"),
    createdAt: integer("created_at").notNull(),
    resolutionNote: text("resolution_note").default("").notNull(),
  },
  (table) => [
    index("reports_status").on(table.status, table.createdAt),
    index("reports_status_resolved").on(table.status, table.resolvedAt.desc(), table.id.desc()),
    index("reports_target").on(table.targetType, table.targetId, table.outcome),
    index("reports_reporter_created").on(table.reporterId, table.createdAt),
    uniqueIndex("reports_open_by_reporter")
      .on(table.reporterId, table.targetType, table.targetId)
      .where(sql`${table.status} = 'open'`),
  ]
);

export const journals = pgTable(
  "journals",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text().notNull(),
    body: text().notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("journals_user").on(table.userId, table.createdAt),
    index("journals_body_trgm").using("gin", table.body.op("gin_trgm_ops")),
  ]
);

export const changelogPosts = pgTable(
  "changelog_posts",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    title: text().notNull(),
    body: text().notNull(),
    author: text().notNull(),
    editor: text().notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("changelog_posts_time").on(table.createdAt, table.id),
    index("changelog_posts_body_trgm").using("gin", table.body.op("gin_trgm_ops")),
    index("changelog_posts_body_image_refs").using("gin", imageTextRefs(table.body)),
  ]
);

export const usernameHistory = pgTable(
  "username_history",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    previous: text().notNull(),
    previousNorm: text("previous_norm").notNull(),
    next: text().notNull(),
    createdAt: integer("created_at").notNull(),
    reservedUntil: integer("reserved_until").notNull(),
    releasedAt: integer("released_at"),
    undoneAt: integer("undone_at"),
    isUndo: boolean("is_undo").default(false).notNull(),
  },
  (table) => [
    index("username_history_user").on(table.userId, table.id),
    index("username_history_name").on(table.previousNorm, table.reservedUntil),
  ]
);

// Kept for staff audit only; nothing reads it back. Usernames have their own history above.
export const accountHistory = pgTable(
  "account_history",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    field: text().notNull(),
    previous: text().notNull(),
    next: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("account_history_user").on(table.userId, table.id)]
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    actorId: integer("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name").default("").notNull(),
    action: text().notNull(),
    targetType: text("target_type").default("").notNull(),
    targetId: integer("target_id"),
    targetLabel: text("target_label").default("").notNull(),
    subjectId: integer("subject_id"),
    note: text().default("").notNull(),
    data: text().default("{}").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("audit_subject").on(table.subjectId, table.createdAt),
    index("audit_time").on(table.createdAt.desc(), table.id.desc()),
    index("audit_actor_lower").on(sql`lower(${table.actorName})`),
    index("audit_target_lower").on(sql`lower(${table.targetLabel})`),
    index("audit_target_trgm").using("gin", sql`${table.targetLabel} gin_trgm_ops`),
    index("audit_note_trgm").using("gin", sql`${table.note} gin_trgm_ops`),
  ]
);

export const modNotes = pgTable(
  "mod_notes",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    authorId: integer("author_id").references(() => users.id, { onDelete: "set null" }),
    body: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("mod_notes_user").on(table.userId, table.createdAt)]
);

export const wikiLocks = pgTable(
  "wiki_locks",
  {
    itemType: text("item_type").notNull(),
    itemId: integer("item_id").notNull(),
    lockedBy: integer("locked_by").references(() => users.id, { onDelete: "set null" }),
    reason: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
    artistRef: kindRef("item_type", "item_id", "artist", () => artists.id),
    albumRef: kindRef("item_type", "item_id", "album", () => albums.id),
    trackRef: kindRef("item_type", "item_id", "track", () => tracks.id),
    tagRef: kindRef("item_type", "item_id", "tag", () => tags.id),
  },
  (table) => [
    primaryKey({ columns: [table.itemType, table.itemId], name: "wiki_locks_item_type_item_id_pk" }),
    ...kindIndexes("wiki_locks", {
      artist: table.artistRef,
      album: table.albumRef,
      track: table.trackRef,
      tag: table.tagRef,
    }),
  ]
);

export const siteSettings = pgTable("site_settings", {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const userArtists = pgTable(
  "user_artists",
  {
    userId: integer("user_id").notNull(),
    artistId: integer("artist_id").notNull(),
    plays: integer().notNull(),
  },
  (table) => [
    index("user_artists_item").on(table.artistId, table.plays),
    index("user_artists_top").on(table.userId, table.plays),
    primaryKey({ columns: [table.userId, table.artistId], name: "user_artists_user_id_artist_id_pk" }),
  ]
);

export const userAlbums = pgTable(
  "user_albums",
  {
    userId: integer("user_id").notNull(),
    albumId: integer("album_id").notNull(),
    plays: integer().notNull(),
  },
  (table) => [
    index("user_albums_item").on(table.albumId, table.plays),
    index("user_albums_top").on(table.userId, table.plays),
    primaryKey({ columns: [table.userId, table.albumId], name: "user_albums_user_id_album_id_pk" }),
  ]
);

export const userTracks = pgTable(
  "user_tracks",
  {
    userId: integer("user_id").notNull(),
    trackId: integer("track_id").notNull(),
    plays: integer().notNull(),
  },
  (table) => [
    index("user_tracks_item").on(table.trackId, table.plays),
    index("user_tracks_top").on(table.userId, table.plays),
    primaryKey({ columns: [table.userId, table.trackId], name: "user_tracks_user_id_track_id_pk" }),
  ]
);

export const dmThreads = pgTable(
  "dm_threads",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userLo: integer("user_lo")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    userHi: integer("user_hi")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text().default("request").notNull(),
    requesterId: integer("requester_id").notNull(),
    createdAt: integer("created_at").notNull(),
    lastAt: integer("last_at").notNull(),
    lastMessageId: integer("last_message_id").default(0).notNull(),
    loRead: integer("lo_read").default(0).notNull(),
    hiRead: integer("hi_read").default(0).notNull(),
    loCleared: integer("lo_cleared").default(0).notNull(),
    hiCleared: integer("hi_cleared").default(0).notNull(),
    loUnread: integer("lo_unread").default(0).notNull(),
    hiUnread: integer("hi_unread").default(0).notNull(),
    loMuted: boolean("lo_muted").default(false).notNull(),
    hiMuted: boolean("hi_muted").default(false).notNull(),
  },
  (table) => [
    index("dm_threads_hi").on(table.userHi, table.lastAt),
    index("dm_threads_lo").on(table.userLo, table.lastAt),
    index("dm_threads_request_hi").on(table.userHi, table.lastAt).where(sql`${table.status} = 'request'`),
    index("dm_threads_request_lo").on(table.userLo, table.lastAt).where(sql`${table.status} = 'request'`),
    index("dm_threads_requester").on(table.requesterId, table.createdAt),
    unique().on(table.userLo, table.userHi),
  ]
);

export const dmMessages = pgTable(
  "dm_messages",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    threadId: integer("thread_id")
      .notNull()
      .references(() => dmThreads.id, { onDelete: "cascade" }),
    senderId: integer("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: text().notNull(),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
    deletedBy: integer("deleted_by"),
    links: text().array().default(sql`'{}'::text[]`).notNull(),
  },
  (table) => [
    index("dm_messages_sender").on(table.senderId, table.createdAt),
    index("dm_messages_thread").on(table.threadId, table.id),
    index("dm_messages_links").using("gin", table.links),
  ]
);

export const dmReactions = pgTable(
  "dm_reactions",
  {
    messageId: integer("message_id")
      .notNull()
      .references(() => dmMessages.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.userId, table.emoji] })]
);

export const dmGroups = pgTable("dm_groups", {
  id: integer().primaryKey().generatedByDefaultAsIdentity(),
  title: text().default("").notNull(),
  ownerId: integer("owner_id")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at").notNull(),
  lastAt: integer("last_at").notNull(),
});

// readId and clearedId are message ids; a new member's clearedId starts at the newest message, so history before
// they joined stays hidden from them.
export const dmGroupMembers = pgTable(
  "dm_group_members",
  {
    groupId: integer("group_id")
      .notNull()
      .references(() => dmGroups.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    joinedAt: integer("joined_at").notNull(),
    readId: integer("read_id").default(0).notNull(),
    clearedId: integer("cleared_id").default(0).notNull(),
    unread: integer().default(0).notNull(),
    muted: boolean().default(false).notNull(),
  },
  (table) => [primaryKey({ columns: [table.groupId, table.userId] }), index("dm_group_members_user").on(table.userId)]
);

// A row with `event` set is a membership or title change, and its body is the line shown for it.
export const dmGroupMessages = pgTable(
  "dm_group_messages",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    groupId: integer("group_id")
      .notNull()
      .references(() => dmGroups.id, { onDelete: "cascade" }),
    senderId: integer("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    body: text().notNull(),
    event: text(),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
    deletedBy: integer("deleted_by"),
  },
  (table) => [
    index("dm_group_messages_group").on(table.groupId, table.id),
    index("dm_group_messages_sender").on(table.senderId, table.createdAt),
  ]
);

export const dmGroupReactions = pgTable(
  "dm_group_reactions",
  {
    messageId: integer("message_id")
      .notNull()
      .references(() => dmGroupMessages.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.userId, table.emoji] })]
);

export const dmFlags = pgTable(
  "dm_flags",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    detail: text().default("").notNull(),
    sample: text().default("").notNull(),
    createdAt: integer("created_at").notNull(),
    resolvedAt: integer("resolved_at"),
    resolvedBy: integer("resolved_by"),
  },
  (table) => [
    index("dm_flags_open").on(table.resolvedAt, table.createdAt),
    uniqueIndex("dm_flags_open_unique").on(table.userId, table.kind).where(sql`${table.resolvedAt} IS NULL`),
  ]
);

export const tasteQueue = pgTable(
  "taste_queue",
  {
    kind: text().notNull(), // "artist" or "user"
    id: integer().notNull(),
    queuedAt: integer("queued_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.id] }), index("taste_queue_age").on(table.queuedAt)]
);

export const tasteNorms = pgTable(
  "taste_norms",
  {
    kind: text().notNull(),
    id: integer().notNull(),
    norm: real().notNull(),
    computedAt: integer("computed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.id] })]
);

export const userNeighbours = pgTable(
  "user_neighbours",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    neighbourId: integer("neighbour_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    score: real().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.neighbourId] }),
    index("user_neighbours_best").on(table.userId, table.score),
  ]
);

export const tasteFactors = pgTable(
  "taste_factors",
  {
    kind: text().notNull(), // "artist" or "user"
    id: integer().notNull(),
    vec: bytea().notNull(), // float32 values
  },
  (table) => [primaryKey({ columns: [table.kind, table.id] })]
);

// tokens are sealed (server/seal.ts)
export const spotifyLinks = pgTable(
  "spotify_links",
  {
    userId: integer("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    // each listener brings their own Spotify app: Spotify caps a development app at a handful of users
    clientId: text("client_id").notNull().default(""),
    spotifyId: text("spotify_id").notNull(),
    displayName: text("display_name").default("").notNull(),
    accessToken: text("access_token").notNull(),
    refreshToken: text("refresh_token").notNull(),
    expiresAt: integer("expires_at").notNull(),
    // Newest played_at (ms) in the completed import range.
    cursor: big("cursor").default(0).notNull(),
    recentBefore: big("recent_before"),
    recentHead: big("recent_head"),
    recentAt: integer("recent_at").default(0).notNull(),
    playingAt: integer("playing_at").default(0).notNull(),
    importedAt: integer("imported_at"),
    recentSuccessAt: big("recent_success_at"),
    recentErrorAt: big("recent_error_at"),
    imported: integer().default(0).notNull(),
    // set when Spotify refuses the link; polling stops until the listener reconnects
    broken: text(),
    // space separated
    scopes: text("scopes").default("").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("spotify_links_due").on(table.recentAt),
    index("spotify_links_playing_due").on(table.playingAt).where(sql`${table.broken} IS NULL`),
  ]
);

export const spotifyAuth = pgTable("spotify_auth", {
  state: text().primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  verifier: text().notNull(),
  clientId: text("client_id").notNull().default(""),
  // where to return to when Spotify comes back through a relay
  origin: text().notNull().default(""),
  redirectUri: text("redirect_uri").notNull(),
  createdAt: integer("created_at").notNull(),
});

// the password is sealed (server/seal.ts)
export const subsonicLinks = pgTable("subsonic_links", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  url: text().notNull(),
  username: text().notNull(),
  password: text().notNull(),
  name: text().default("").notNull(),
  version: text().default("").notNull(),
  openSubsonic: boolean("open_subsonic").default(false).notNull(),
  tokenAuth: boolean("token_auth").default(true).notNull(),
  createdAt: integer("created_at").notNull(),
});

// the password is sealed (server/seal.ts)
export const jellyfinLinks = pgTable("jellyfin_links", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  url: text().notNull(),
  username: text().notNull(),
  password: text().notNull(),
  jellyfinUserId: text("jellyfin_user_id").notNull(),
  deviceId: text("device_id").notNull(),
  name: text().default("").notNull(),
  version: text().default("").notNull(),
  createdAt: integer("created_at").notNull(),
});

// kind: "scrobbles" or "loved" (from a file), "lastfm" (read from a Last.fm profile), or "listenbrainz" (export ZIP).
// status: "uploading" (file chunks still arriving), "queued", "running", "done", "failed" or "cancelled".
// cursor: how many rows have been worked through (files), or Last.fm pages read in the current phase.
export const importJobs = pgTable(
  "import_jobs",
  {
    id: integer().primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    status: text().notNull(),
    lastfmUser: text("lastfm_user"),
    // Last.fm: "scrobbles" then "loved"; plays after `lastfmTo` are left out so pages don't shift while reading
    phase: text().default("scrobbles").notNull(),
    lastfmTo: integer("lastfm_to"),
    // a scrobble upload from Last.fm that fetches the profile's loved tracks once its rows are in
    thenLoved: boolean("then_loved").default(false).notNull(),
    pages: integer().default(0).notNull(),
    cursor: integer().default(0).notNull(),
    total: integer().default(0).notNull(),
    done: integer().default(0).notNull(),
    accepted: integer().default(0).notNull(),
    failures: integer().default(0).notNull(),
    error: text(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("import_jobs_user").on(table.userId, table.createdAt), index("import_jobs_status").on(table.status)]
);

export const importReceipts = pgTable("import_receipts", {
  jobId: integer("job_id")
    .primaryKey()
    .references(() => importJobs.id, { onDelete: "cascade" }),
  source: text(),
  added: integer().default(0).notNull(),
  duplicates: integer().default(0).notNull(),
  rejected: integer().default(0).notNull(),
  from: integer("date_from"),
  to: integer("date_to"),
  rejectedRows: jsonb("rejected_rows").$type<ImportRejection[]>().default([]).notNull(),
});

export const importChunks = pgTable(
  "import_chunks",
  {
    jobId: integer("job_id")
      .notNull()
      .references(() => importJobs.id, { onDelete: "cascade" }),
    n: integer().notNull(),
    rows: jsonb().$type<ImportRow[]>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.n], name: "import_chunks_pk" })]
);

export const importFeedback = pgTable(
  "import_feedback",
  {
    jobId: integer("job_id")
      .notNull()
      .references(() => importJobs.id, { onDelete: "cascade" }),
    mbid: text().notNull(),
    lovedAt: integer("loved_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.mbid] })]
);

// A row means the listener asked for plays to be logged from their Discord status.
export const discordPresence = pgTable("discord_presence", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  lastPlayAt: integer("last_play_at"),
  createdAt: integer("created_at").notNull(),
});

// A row means the listener asked for their listening to show on their Discord profile. Tokens are sealed (server/seal.ts).
export const discordRichPresence = pgTable("discord_rich_presence", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  discordId: text("discord_id").notNull(),
  name: text().default("").notNull(),
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: integer("expires_at").notNull(),
  on: boolean().default(true).notNull(),
  image: text().$type<PresenceImage>().default("album").notNull(),
  details: text().$type<PresenceDetails>().default("trackArtist").notNull(),
  layout: text().$type<PresenceLayout>().default("stacked").notNull(),
  branding: boolean().default(true).notNull(),
  activityType: text("activity_type").$type<PresenceActivityType>().default("listening").notNull(),
  // set when Discord refuses the link; updates stop until the listener connects again
  broken: boolean().default(false).notNull(),
  createdAt: integer("created_at").notNull(),
});

// Points for scrobbles that could not have been listened to (server/listening/suspicion.ts).
export const listeningSuspicion = pgTable("listening_suspicion", {
  userId: integer("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  score: real().default(0).notNull(),
  // what the suspicious plays mostly went to, kept for the report
  target: text(),
  updatedAt: integer("updated_at").notNull(),
});

// Plays written in the same transaction as their scrobble, so a crash before scoring cannot skip them.
export const suspicionQueue = pgTable(
  "suspicion_queue",
  {
    scrobbleId: integer("scrobble_id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    playedAt: integer("played_at").notNull(),
    attempts: integer().default(0).notNull(),
    nextAt: integer("next_at").default(0).notNull(),
  },
  (table) => [index("suspicion_queue_due").on(table.nextAt, table.userId)]
);
