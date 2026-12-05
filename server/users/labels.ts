import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { userLabels, userLabelAssignments, users } from "../db/schema";
import { adminOnly, owner } from "../guards";
import { bad, missing, Router } from "../http";
import { getJson, setJson } from "../kv";
import { audit } from "../site/audit";
import { inviterNames } from "../invites/repo";
import { INVITE_TIERS, tierFor } from "../../shared/invites";
import { LABEL_ICONS, type LabelDirectory, type UserLabel } from "../../shared/user-labels";

export const router = new Router({ jsonOnly: true });

const STAMP = "user-labels:stamp";
const DIRECTORY_MS = 5 * 60_000;

/** Bumped whenever a label or an assignment changes, which retires every cached copy. */
const stamp = async () => (await getJson<number>(STAMP)) ?? 0;
export const directoryChanged = () => setJson(STAMP, Date.now(), 24 * 3600_000);

type CachedDirectory = LabelDirectory & { orders: Record<string, number[]> };

async function directory(includeBanned = false): Promise<CachedDirectory> {
  const key = `user-labels:v2:${includeBanned ? "all" : "public"}:${await stamp()}`;
  const cached = await getJson<CachedDirectory>(key);
  if (cached) return cached;
  const labels = await db.select().from(userLabels).orderBy(userLabels.id);
  const assignments = await db
    .select({ name: users.username, labelId: userLabelAssignments.labelId })
    .from(userLabelAssignments)
    .innerJoin(users, eq(users.id, userLabelAssignments.userId))
    .where(includeBanned ? undefined : eq(users.banned, false))
    .orderBy(asc(userLabelAssignments.position), userLabelAssignments.labelId);
  const users_: Record<string, number[]> = Object.create(null);
  const orders: Record<string, number[]> = Object.create(null);
  for (const row of assignments) (users_[row.name.toLowerCase()] ??= []).push(row.labelId);
  if (!includeBanned) {
    const badges = await db.execute<{ name: string; labelId: number }>(sql`
      WITH RECURSIVE badges(role_id, badge_id) AS (
        SELECT id, badge_id FROM access_roles WHERE badge_id IS NOT NULL
        UNION
        SELECT p.role_id, b.badge_id FROM badges b JOIN access_role_parents p ON p.parent_id = b.role_id
      ), members(user_id, badge_id) AS (
        SELECT a.user_id, b.badge_id FROM badges b JOIN access_user_roles a ON a.role_id = b.role_id
        UNION
        SELECT u.id, b.badge_id FROM badges b JOIN access_roles r ON r.id = b.role_id AND r.system = 'default'
        CROSS JOIN users u
      )
      SELECT u.username AS name, m.badge_id AS "labelId"
      FROM members m JOIN users u ON u.id = m.user_id WHERE NOT u.banned
      ORDER BY m.badge_id
    `);
    for (const { name, labelId } of badges) {
      const ids = (users_[name.toLowerCase()] ??= []);
      if (!ids.includes(labelId)) ids.push(labelId);
    }
    const preferences = await db
      .select({ name: users.username, order: users.badgeOrder })
      .from(users)
      .where(sql`NOT ${users.banned} AND cardinality(${users.badgeOrder}) > 0`);
    for (const { name, order } of preferences) orders[name.toLowerCase()] = order;
  }
  const built = { labels: labels as UserLabel[], users: users_, orders };
  await setJson(key, built, DIRECTORY_MS);
  return built;
}

/** The cached directory is shared, so anything that adds to it starts from its own copy. */
const copied = (d: LabelDirectory): LabelDirectory => ({
  labels: [...d.labels],
  users: Object.fromEntries(Object.entries(d.users).map(([name, ids]) => [name, [...ids]])),
});

// Invite tiers show as labels too, after any staff ones.
async function publicDirectory(): Promise<LabelDirectory> {
  const [base, inviters] = await Promise.all([directory(), inviterNames()]);
  const directory_ = copied(base);
  const tiers = INVITE_TIERS.map((t, i) => ({ id: -1 - i, text: t.role, icon: "medal" as const, color: t.color }));
  for (const { name, invited } of inviters) {
    const tier = tierFor(invited);
    if (tier >= 0) (directory_.users[name.toLowerCase()] ??= []).push(tiers[tier]!.id);
  }
  for (const [name, order] of Object.entries(base.orders)) {
    const ids = directory_.users[name];
    if (!ids) continue;
    const remaining = new Set(ids);
    directory_.users[name] = [...order.filter((id) => remaining.delete(id)), ...remaining];
  }
  return { labels: [...directory_.labels, ...tiers], users: directory_.users };
}

router.get<LabelDirectory>("/api/user-labels", publicDirectory);
router.patch("/api/me/badge-order", async (c) => {
  const user = owner(c);
  const order = c.body.order;
  if (!Array.isArray(order) || order.some((id) => !Number.isSafeInteger(id))) return bad("invalidBadgeOrder");
  const ids = (await publicDirectory()).users[user.username.toLowerCase()] ?? [];
  const available = new Set(ids);
  if (order.length !== ids.length || !order.every((id) => available.delete(id))) bad("invalidBadgeOrder");
  await db.update(users).set({ badgeOrder: order }).where(eq(users.id, user.id));
  await directoryChanged();
  return { ok: true };
});
router.get<LabelDirectory>("/api/admin/user-labels", async (c) => {
  adminOnly(c, "labels.manage");
  const { labels, users } = await directory(true);
  return { labels, users };
});

function definition(body: Record<string, unknown>) {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 40) bad("tagTextLength");
  if (!LABEL_ICONS.includes(body.icon as never)) bad("chooseSupportedIcon");
  if (typeof body.color !== "string" || !/^#[0-9a-f]{6}$/i.test(body.color)) bad("chooseSixDigitHexColor");
  return { text, icon: body.icon as string, color: body.color as string };
}
router.post("/api/admin/user-labels", async (c) => {
  const actor = adminOnly(c, "labels.manage");
  const value = definition(c.body);
  const [row] = await db.insert(userLabels).values(value).returning();
  await directoryChanged();
  await audit(actor, {
    action: "user-label.create",
    targetType: "user-label",
    targetId: row!.id,
    label: value.text,
    data: value,
  });
  return { ok: true };
});
router.patch("/api/admin/user-labels/:id", async (c) => {
  const actor = adminOnly(c, "labels.manage");
  const value = definition(c.body);
  const [row] = await db
    .update(userLabels)
    .set(value)
    .where(eq(userLabels.id, Number(c.params[0]) || 0))
    .returning();
  if (!row) missing("tagNotFound");
  await directoryChanged();
  await audit(actor, {
    action: "user-label.edit",
    targetType: "user-label",
    targetId: row.id,
    label: value.text,
    data: value,
  });
  return { ok: true };
});
router.delete("/api/admin/user-labels/:id", async (c) => {
  const actor = adminOnly(c, "labels.manage");
  const [row] = await db
    .delete(userLabels)
    .where(eq(userLabels.id, Number(c.params[0]) || 0))
    .returning();
  if (!row) missing("tagNotFound");
  await directoryChanged();
  await audit(actor, { action: "user-label.delete", targetType: "user-label", targetId: row.id, label: row.text });
  return { ok: true };
});
router.patch("/api/admin/users/:name/labels", async (c) => {
  const actor = adminOnly(c, "labels.manage");
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.usernameNorm, (c.params[0] ?? "").toLowerCase()))
    .limit(1);
  if (!user) missing("userNotFound");
  const raw = c.body.ids;
  if (
    !Array.isArray(raw) ||
    raw.length > 20 ||
    raw.some((id) => !Number.isInteger(id) || id <= 0) ||
    new Set(raw).size !== raw.length
  )
    bad("chooseUp20DistinctTags");
  const ids = raw as number[];
  await db.transaction(async (tx) => {
    const available = await tx.select().from(userLabels).for("share");
    if (ids.some((id) => !available.some((label) => label.id === id))) bad("oneThoseTagsNoLonger");
    await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for("update");
    await tx.delete(userLabelAssignments).where(eq(userLabelAssignments.userId, user.id));
    if (ids.length)
      await tx
        .insert(userLabelAssignments)
        .values(ids.map((labelId, position) => ({ userId: user.id, labelId, position })));
  });
  await directoryChanged();
  await audit(actor, {
    action: "user.labels",
    targetType: "user",
    targetId: user.id,
    subjectId: user.id,
    label: user.username,
    data: { ids },
  });
  return { ok: true };
});
