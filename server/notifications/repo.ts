import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import * as Sentry from "@sentry/bun";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db/client";
import { blocks, notifications, users } from "../db/schema";
import { first, now } from "../util";
import { mailNotice } from "./email";
import { cosmeticsFor, appearanceCols, styleCols, userAppearance } from "../users/appearance";
import { unreadCount } from "../auth/repo";
import { push } from "../realtime";
import type { InboxFilter, Notification, NotificationEvent } from "../../shared/notifications";
import type { UserAppearance } from "../../shared/username-fonts";

// Replies name the wall's or journal's owner by id, so links follow renames instead of an alias that can lapse.
const owners = alias(users, "owners");

export async function notify(
  userId: number,
  type: string,
  actorId: number,
  { ownerId = null, ...data }: Record<string, unknown> & { ownerId?: number | null } = {},
  checked = false
): Promise<void> {
  if (userId === actorId) return;
  if (!checked) {
    const blocked = await first(
      db
        .select({ one: sql`1` })
        .from(blocks)
        .where(and(eq(blocks.blockerId, userId), eq(blocks.blockedId, actorId)))
        .limit(1)
    );
    if (blocked) return;
  }
  const [added] = await db
    .insert(notifications)
    // Messages have their own unread badge, so their inbox notice starts read instead of counting twice.
    .values({ userId, type, actorId, ownerId, data: JSON.stringify(data), read: type === "message", createdAt: now() })
    .returning();
  if (!added) throw new Error("The notification was not stored");
  publishNotice(added);
}

export function publishNotice(added: typeof notifications.$inferSelect) {
  void deliverNotice(added).catch((error) =>
    Sentry.captureException(error, { extra: { userId: added.userId, notificationId: added.id } })
  );
}

async function deliverNotice(added: typeof notifications.$inferSelect) {
  const { userId, type } = added;
  const [notice] = await db
    .select({
      actorId: users.id,
      username: users.username,
      ...styleCols,
      image: users.imageId,
      cosmetics: appearanceCols.cosmetics,
      owner: owners.username,
    })
    .from(notifications)
    .leftJoin(users, eq(users.id, notifications.actorId))
    .leftJoin(owners, eq(owners.id, notifications.ownerId))
    .where(eq(notifications.id, added.id));
  if (!notice) return;
  const event: NotificationEvent = {
    t: "notification",
    notification: shape({ ...added, ...notice }),
    unread: await unreadCount(userId),
  };
  push(userId, event);
  if (type !== "message") void mailNotice(userId, type, notice.username, notice.owner, details(added.data));
}

export const notifiedSince = async (userId: number, type: string, actorId: number, since: number): Promise<boolean> =>
  !!(await first(
    db
      .select({ one: sql`1` })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.type, type),
          eq(notifications.actorId, actorId),
          gte(notifications.createdAt, since)
        )
      )
      .limit(1)
  ));

type NotificationRow = Omit<UserAppearance, "usernameFont"> & { usernameFont: string | null } & {
  id: number;
  actorId: number | null;
  type: string;
  data: string;
  read: boolean;
  createdAt: number;
  username: string | null;
  image: string | null;
  owner: string | null;
};

const rows = () =>
  db
    .select({
      id: notifications.id,
      type: notifications.type,
      data: notifications.data,
      read: notifications.read,
      createdAt: notifications.createdAt,
      actorId: users.id,
      username: users.username,
      ...styleCols,
      image: users.imageId,
      owner: owners.username,
      total: sql<number>`count(*) over ()`,
    })
    .from(notifications)
    .leftJoin(users, eq(users.id, notifications.actorId))
    .leftJoin(owners, eq(owners.id, notifications.ownerId))
    .$dynamic();

export async function latestFor(
  userId: number,
  limit: number,
  offset: number,
  filter: InboxFilter = "all"
): Promise<{ items: NotificationRow[]; total: number }> {
  const where = and(eq(notifications.userId, userId), inboxCondition(filter));
  const list = await rows()
    .where(where)
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit)
    .offset(offset);
  const actors = [...new Set(list.map((row) => row.actorId).filter((id): id is number => id !== null))];
  const equipped = await cosmeticsFor(actors);
  const items = list.map(({ total: _, ...row }) => ({
    ...row,
    cosmetics: row.actorId === null ? [] : (equipped.get(row.actorId) ?? []),
  }));
  return { items, total: list[0]?.total ?? (offset === 0 ? 0 : await db.$count(notifications, where)) };
}

function inboxCondition(filter: InboxFilter) {
  if (filter === "unread") return eq(notifications.read, false);
  if (filter === "messages") return eq(notifications.type, "message");
  if (filter === "activity") return ne(notifications.type, "message");
}

function details(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const shape = (n: NotificationRow): Notification => {
  const data = details(n.data);
  return {
    id: n.id,
    type: n.type,
    data: n.owner ? { ...data, owner: n.owner } : data,
    read: n.read,
    createdAt: n.createdAt,
    actor: { ...userAppearance(n), username: n.username, image: n.image },
  };
};

export async function markRead(userId: number, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await db
    .update(notifications)
    .set({ read: true })
    .where(and(eq(notifications.userId, userId), inArray(notifications.id, ids)));
}

export async function markAllRead(userId: number, filter: InboxFilter): Promise<void> {
  await db
    .update(notifications)
    .set({ read: true })
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.read, false),
        inboxCondition(filter === "unread" ? "all" : filter)
      )
    );
}
