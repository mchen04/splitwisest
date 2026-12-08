import { sql } from "./db";
import type { DebtEvidenceLink } from "./ai-debt-explanation";

export interface EvidenceItem {
  kind: string;
  label: string;
  href: string;
  recordId: number | null;
  groupId: number | null;
  groupName: string | null;
}

export type RefKind =
  | "expense"
  | "payment"
  | "adjustment"
  | "group"
  | "person"
  | "comment"
  | "receipt"
  | "message"
  | "recurring"
  | "unit"
  | "activity"
  | "notification"
  | "nudge"
  | "friend_request";

export interface RefContext {
  expenseId?: number | null;
  friendId?: number | null;
}

export interface RefInfo {
  ref: string;
  kind: RefKind;
  label: string;
  href: string;
  recordId: number | null;
  groupId: number | null;
  groupName?: string | null;
  title?: string | null;
  name?: string | null;
  body?: string | null;
}

export interface SourceRef {
  ref: string;
  groupId: number | null;
  groupName?: string | null;
}

export interface RenderedAnswer {
  body: string;
  links: DebtEvidenceLink[];
}

const REF_KIND_PATTERN = "expense|payment|adjustment|group|person|comment|receipt|message|recurring|unit|activity|notification|nudge|friend_request";
const REF_PATTERN = new RegExp(`^(${REF_KIND_PATTERN}):(\\d+)$`);
const MARKER = new RegExp(`\\[\\[(${REF_KIND_PATTERN}):(\\d+)\\]\\]`, "g");

const GROUP_REQUIRED: RefKind[] = ["expense", "adjustment", "comment", "receipt", "recurring", "unit"];

export function parseRef(value: string): { kind: RefKind; id: number } | null {
  const match = REF_PATTERN.exec(value.trim());
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { kind: match[1] as RefKind, id };
}

export function refHref(kind: RefKind, id: number, groupId: number | null, context?: RefContext): string {
  if (kind === "expense") return `/groups/${groupId}?expense=${id}`;
  if (kind === "payment") {
    return groupId === null
      ? `/people?payment=${id}`
      : `/groups/${groupId}?tab=balances&payment=${id}`;
  }
  if (kind === "adjustment") return `/groups/${groupId}?tab=balances&adjustment=${id}`;
  if (kind === "group") return `/groups/${id}?tab=balances`;
  if (kind === "person") return `/people/${id}`;
  if (kind === "comment") {
    return groupId === null || !context?.expenseId
      ? `/groups/${groupId}?tab=activity`
      : `/groups/${groupId}?expense=${context.expenseId}&comment=${id}`;
  }
  if (kind === "receipt") {
    return groupId === null || !context?.expenseId
      ? `/groups/${groupId}?tab=activity`
      : `/groups/${groupId}?expense=${context.expenseId}&receipt=${id}`;
  }
  if (kind === "message") {
    return groupId !== null
      ? `/groups/${groupId}?tab=chat&message=${id}`
      : context?.friendId
        ? `/chat/${context.friendId}?message=${id}`
        : `/chat?message=${id}`;
  }
  if (kind === "recurring") return `/groups/${groupId}?recurring=${id}`;
  if (kind === "unit") return `/groups/${groupId}?tab=balances&unit=${id}`;
  if (kind === "activity") {
    return groupId !== null
      ? `/groups/${groupId}?tab=activity&activity=${id}`
      : `/activity?activity=${id}`;
  }
  if (kind === "notification") return `/notifications/${id}`;
  if (kind === "nudge") return `/notifications?nudge=${id}`;
  return `/balances?friendRequest=${id}`;
}

export function refHrefWithPayment(
  kind: RefKind,
  id: number,
  groupId: number | null,
  paymentCounterpartyId?: number | null,
  context?: RefContext
): string {
  if (kind === "payment" && groupId === null) {
    return paymentCounterpartyId
      ? `/people/${paymentCounterpartyId}?payment=${id}`
      : `/people?payment=${id}`;
  }
  return refHref(kind, id, groupId, context);
}

export function refInfo(
  kind: RefKind,
  id: number,
  label: string,
  groupId: number | null,
  paymentCounterpartyId?: number | null,
  groupName?: string | null,
  context?: RefContext
): RefInfo {
  return {
    ref: `${kind}:${id}`,
    kind,
    label,
    href: refHrefWithPayment(kind, id, groupId, paymentCounterpartyId, context),
    recordId: id,
    groupId,
    groupName: groupName ?? null,
  };
}

export function sourceRefKey(source: SourceRef): string {
  return `${source.ref}|${source.groupId ?? "null"}`;
}

export function parseSourceRefList(value: unknown): SourceRef[] | null {
  if (!Array.isArray(value)) return null;
  const out: SourceRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const raw = item as Record<string, unknown>;
    if (typeof raw.ref !== "string") return null;
    const parsed = parseRef(raw.ref);
    if (!parsed) return null;
    if (!("groupId" in raw)) return null;
    const groupId = raw.groupId === null ? null : Number(raw.groupId);
    if (groupId !== null && (!Number.isSafeInteger(groupId) || groupId <= 0)) return null;
    if (parsed.kind === "group" && groupId !== parsed.id) return null;
    if (GROUP_REQUIRED.includes(parsed.kind) && groupId === null) return null;
    const source: SourceRef = { ref: raw.ref, groupId };
    if (typeof raw.groupName === "string") source.groupName = raw.groupName;
    out.push(source);
  }
  return mergeSourceRefs(out);
}

export function mergeSourceRefs(...lists: SourceRef[][]): SourceRef[] {
  const merged = new Map<string, SourceRef>();
  for (const list of lists) {
    for (const source of list) merged.set(sourceRefKey(source), source);
  }
  return [...merged.values()];
}

export function scanSourceRefs(value: unknown): SourceRef[] {
  const found = new Map<string, SourceRef>();
  const add = (ref: string, groupId: number | null, groupName: string | null = null) => {
    const parsed = parseRef(ref);
    if (!parsed) return;
    const resolvedGroup = parsed.kind === "group" ? parsed.id : groupId;
    const source: SourceRef = { ref: ref.trim(), groupId: resolvedGroup };
    if (groupName !== null) source.groupName = groupName;
    found.set(sourceRefKey(source), source);
  };
  const walk = (node: unknown, inheritedGroupId: number | null): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inheritedGroupId);
      return;
    }
    if (!node || typeof node !== "object") return;
    const object = node as Record<string, unknown>;
    const ownGroupId = typeof object.groupId === "number" && Number.isSafeInteger(object.groupId) &&
      object.groupId > 0 ? object.groupId : null;
    const groupId = ownGroupId ?? inheritedGroupId;
    const groupName = typeof object.groupName === "string" ? object.groupName : null;
    if (ownGroupId !== null) add(`group:${ownGroupId}`, ownGroupId);
    for (const [key, item] of Object.entries(object)) {
      if (key === "groupId") continue;
      if (key === "ref" && typeof item === "string") {
        const parsed = parseRef(item.trim());
        if (parsed) add(item.trim(), parsed.kind === "group" ? parsed.id : groupId, groupName);
      }
      if (item && typeof item === "object") walk(item, groupId);
    }
  };
  walk(value, null);
  return [...found.values()];
}

export function sourceRefsFromEvidenceLinks(links: DebtEvidenceLink[]): SourceRef[] | null {
  const out: SourceRef[] = [];
  for (const link of links) {
    const parsed = storedLinkRef(link);
    if (!parsed) return null;
    if (parsed.kind === "balances") {
      if (parsed.groupId === null) return null;
      out.push({ ref: `group:${parsed.groupId}`, groupId: parsed.groupId });
      continue;
    }
    out.push({ ref: `${parsed.kind}:${parsed.id}`, groupId: parsed.groupId });
  }
  return mergeSourceRefs(out);
}

export function evidenceKind(kind: RefKind): DebtEvidenceLink["kind"] {
  return kind as DebtEvidenceLink["kind"];
}

export function storedLinkRef(link: { kind: string; href: string; recordId: number | null }): {
  kind: RefKind | "balances";
  id: number;
  groupId: number | null;
} | null {
  let url: URL;
  try {
    url = new URL(link.href, "http://splitsies.local");
  } catch {
    return null;
  }
  const hrefGroup = /^\/groups\/(\d+)$/.exec(url.pathname);
  const hrefGroupId = hrefGroup ? Number(hrefGroup[1]) : null;
  const kindMap: Record<string, RefKind> = {
    expense: "expense",
    repayment: "payment",
    payment: "payment",
    adjustment: "adjustment",
    group: "group",
    person: "person",
    comment: "comment",
    receipt: "receipt",
    message: "message",
    recurring: "recurring",
    unit: "unit",
    activity: "activity",
    notification: "notification",
    nudge: "nudge",
    friend_request: "friend_request",
  };
  const declared = kindMap[link.kind];
  const personMatch = /^\/people\/(\d+)$/.exec(url.pathname);
  if (declared && link.recordId !== null && link.recordId !== undefined) {
    const id = Number(link.recordId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (declared === "payment" && hrefGroupId === null && personMatch && url.searchParams.has("payment")) {
      return { kind: "payment", id, groupId: null };
    }
    if (declared === "person" && url.searchParams.has("payment")) {
      const paymentId = Number(url.searchParams.get("payment"));
      return Number.isSafeInteger(paymentId) && paymentId > 0 ? { kind: "payment", id: paymentId, groupId: null } : null;
    }
    if (declared === "notification" || declared === "nudge" || declared === "friend_request") {
      return { kind: declared, id, groupId: null };
    }
    if (declared === "message" && hrefGroupId === null) return { kind: declared, id, groupId: null };
    if (declared === "activity") return { kind: declared, id, groupId: hrefGroupId };
    const groupId = declared === "person" ? null : hrefGroupId;
    if (declared !== "person" && declared !== "group" && groupId === null) return null;
    return { kind: declared, id, groupId: declared === "group" ? id : groupId };
  }
  const chatMatch = /^\/chat\/(\d+)$/.exec(url.pathname);
  if (chatMatch && url.searchParams.has("message")) {
    const id = Number(url.searchParams.get("message"));
    return Number.isSafeInteger(id) && id > 0 ? { kind: "message", id, groupId: null } : null;
  }
  const notificationMatch = /^\/notifications\/(\d+)$/.exec(url.pathname);
  if (notificationMatch) {
    const id = Number(notificationMatch[1]);
    return Number.isSafeInteger(id) && id > 0 ? { kind: "notification", id, groupId: null } : null;
  }
  if (url.pathname === "/notifications" && url.searchParams.has("nudge")) {
    const id = Number(url.searchParams.get("nudge"));
    return Number.isSafeInteger(id) && id > 0 ? { kind: "nudge", id, groupId: null } : null;
  }
  if (url.pathname === "/balances" && url.searchParams.has("friendRequest")) {
    const id = Number(url.searchParams.get("friendRequest"));
    return Number.isSafeInteger(id) && id > 0 ? { kind: "friend_request", id, groupId: null } : null;
  }
  if (link.kind === "adjustment" && (link.recordId === null || link.recordId === undefined)) return null;
  const groupMatch = /^\/groups\/(\d+)$/.exec(url.pathname);
  if (groupMatch) {
    const groupId = Number(groupMatch[1]);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) return null;
    if (url.searchParams.has("expense")) {
      const id = Number(url.searchParams.get("expense"));
      return id > 0 ? { kind: "expense", id, groupId } : null;
    }
    if (url.searchParams.has("payment")) {
      const id = Number(url.searchParams.get("payment"));
      return id > 0 ? { kind: "payment", id, groupId } : null;
    }
    if (url.searchParams.has("adjustment")) {
      const id = Number(url.searchParams.get("adjustment"));
      return id > 0 ? { kind: "adjustment", id, groupId } : null;
    }
    if (url.searchParams.has("comment")) {
      const id = Number(url.searchParams.get("comment"));
      return id > 0 ? { kind: "comment", id, groupId } : null;
    }
    if (url.searchParams.has("receipt")) {
      const id = Number(url.searchParams.get("receipt"));
      return id > 0 ? { kind: "receipt", id, groupId } : null;
    }
    if (url.searchParams.has("message")) {
      const id = Number(url.searchParams.get("message"));
      return id > 0 ? { kind: "message", id, groupId } : null;
    }
    if (url.searchParams.has("recurring")) {
      const id = Number(url.searchParams.get("recurring"));
      return id > 0 ? { kind: "recurring", id, groupId } : null;
    }
    if (url.searchParams.has("unit")) {
      const id = Number(url.searchParams.get("unit"));
      return id > 0 ? { kind: "unit", id, groupId } : null;
    }
    if (url.searchParams.get("tab") === "balances") {
      return { kind: "balances", id: groupId, groupId };
    }
    return null;
  }
  if (personMatch) {
    const id = Number(personMatch[1]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (url.searchParams.has("payment")) {
      const paymentId = Number(url.searchParams.get("payment"));
      return Number.isSafeInteger(paymentId) && paymentId > 0 ? { kind: "payment", id: paymentId, groupId: null } : null;
    }
    return { kind: "person", id, groupId: null };
  }
  return null;
}

function idsBy(items: { id: number; groupId: number | null }[]) {
  return items.map((item) => item.id);
}

async function storedGroupMemberships(viewerId: number, groupIds: number[]): Promise<Set<number>> {
  if (groupIds.length === 0) return new Set();
  const rows = (await sql`
    SELECT group_id FROM group_members
    WHERE user_id = ${viewerId} AND group_id = ANY(${groupIds}::bigint[])`) ?? [];
  return new Set(rows.map((row) => Number(row.group_id)));
}

export async function accessibleRefs(refs: RefInfo[], viewerId: number): Promise<Set<string>> {
  const accessible = new Set<string>();
  const expenses = refs.filter((ref) => ref.kind === "expense" && ref.recordId !== null)
    .map((ref) => ({ id: Number(ref.recordId), groupId: ref.groupId }));
  if (expenses.length > 0) {
    const rows = (await sql`
      SELECT e.id, e.group_id FROM expenses e
      WHERE e.id = ANY(${idsBy(expenses)}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const item of expenses) {
      if (found.get(item.id) === item.groupId) accessible.add(`expense:${item.id}`);
    }
    const unresolved = expenses.filter((item) => found.get(item.id) !== item.groupId);
    if (unresolved.length > 0) {
      const unresolvedIds = [...new Set(unresolved.map((item) => item.id))];
      const existingRows = (await sql`
        SELECT id, group_id FROM expenses WHERE id = ANY(${unresolvedIds}::bigint[])`) ?? [];
      const existing = new Map(existingRows.map((row) => [Number(row.id), Number(row.group_id)]));
      const storedIds = [...new Set(unresolved.map((item) => item.groupId).filter((id): id is number => id !== null))];
      const memberStored = await storedGroupMemberships(viewerId, storedIds);
      for (const item of unresolved) {
        if (item.groupId === null || !memberStored.has(item.groupId)) continue;
        const actual = existing.get(item.id);
        if (actual === undefined || actual === item.groupId || found.has(item.id)) {
          accessible.add(`expense:${item.id}`);
        }
      }
    }
  }
  const payments = refs.filter((ref) => ref.kind === "payment" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (payments.length > 0) {
    const rows = (await sql`
      SELECT s.id, s.group_id FROM settlements s
      WHERE s.id = ANY(${payments}::bigint[])
        AND (
          (s.group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = s.group_id AND gm.user_id = ${viewerId}
          ))
          OR (s.group_id IS NULL AND (s.payer_id = ${viewerId} OR s.recipient_id = ${viewerId}))
        )`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), row.group_id === null ? null : Number(row.group_id)]));
    for (const ref of refs.filter((entry) => entry.kind === "payment" && entry.recordId !== null)) {
      if (found.get(Number(ref.recordId)) === ref.groupId) accessible.add(`payment:${ref.recordId}`);
    }
    const unresolved = refs.filter((entry) =>
      entry.kind === "payment" && entry.recordId !== null && entry.groupId !== null && !accessible.has(`payment:${entry.recordId}`)
    );
    if (unresolved.length > 0) {
      const unresolvedIds = [...new Set(unresolved.map((ref) => Number(ref.recordId)))];
      const existingRows = (await sql`
        SELECT id, group_id FROM settlements WHERE id = ANY(${unresolvedIds}::bigint[])`) ?? [];
      const existing = new Map(existingRows.map((row) => [
        Number(row.id),
        row.group_id === null ? null : Number(row.group_id),
      ]));
      const storedIds = [...new Set(unresolved.map((ref) => ref.groupId).filter((id): id is number => id !== null))];
      const memberStored = await storedGroupMemberships(viewerId, storedIds);
      for (const ref of unresolved) {
        if (ref.groupId === null || !memberStored.has(ref.groupId)) continue;
        const actual = existing.get(Number(ref.recordId));
        if (actual === undefined || actual === ref.groupId || found.has(Number(ref.recordId))) {
          accessible.add(`payment:${ref.recordId}`);
        }
      }
    }
  }
  const adjustments = refs.filter((ref) => ref.kind === "adjustment" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (adjustments.length > 0) {
    const rows = (await sql`
      SELECT go.id, go.group_id FROM group_obligations go
      WHERE go.id = ANY(${adjustments}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const ref of refs.filter((entry) => entry.kind === "adjustment" && entry.recordId !== null)) {
      if (found.get(Number(ref.recordId)) === ref.groupId) accessible.add(`adjustment:${ref.recordId}`);
    }
    const unresolved = refs.filter((entry) =>
      entry.kind === "adjustment" && entry.recordId !== null && !accessible.has(`adjustment:${entry.recordId}`)
    );
    if (unresolved.length > 0) {
      const unresolvedIds = [...new Set(unresolved.map((ref) => Number(ref.recordId)))];
      const existingRows = (await sql`
        SELECT id, group_id FROM group_obligations WHERE id = ANY(${unresolvedIds}::bigint[])`) ?? [];
      const existing = new Map(existingRows.map((row) => [Number(row.id), Number(row.group_id)]));
      const storedIds = [...new Set(unresolved.map((ref) => ref.groupId).filter((id): id is number => id !== null))];
      const memberStored = await storedGroupMemberships(viewerId, storedIds);
      for (const ref of unresolved) {
        if (ref.groupId === null || !memberStored.has(ref.groupId)) continue;
        const actual = existing.get(Number(ref.recordId));
        if (actual === undefined || actual === ref.groupId || found.has(Number(ref.recordId))) {
          accessible.add(`adjustment:${ref.recordId}`);
        }
      }
    }
  }
  const groups = refs.filter((ref) => ref.kind === "group" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (groups.length > 0) {
    const rows = (await sql`
      SELECT g.id FROM groups g
      WHERE g.id = ANY(${groups}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Set(rows.map((row) => Number(row.id)));
    for (const id of groups) if (found.has(id)) accessible.add(`group:${id}`);
  }
  const people = refs.filter((ref) => ref.kind === "person" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (people.length > 0) {
    const rows = (await sql`
      SELECT u.id FROM users u
      WHERE u.id = ANY(${people}::bigint[]) AND u.deleted_at IS NULL AND u.id <> ${viewerId}
        AND (
          EXISTS (
            SELECT 1 FROM group_members mine
            JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = u.id
            WHERE mine.user_id = ${viewerId}
          )
          OR EXISTS (
            SELECT 1 FROM friendships f
            WHERE f.user_a = LEAST(${viewerId}, u.id) AND f.user_b = GREATEST(${viewerId}, u.id)
          )
        )`) ?? [];
    const found = new Set(rows.map((row) => Number(row.id)));
    for (const id of people) if (found.has(id)) accessible.add(`person:${id}`);
  }
  const groupOf = (kind: RefKind) => refs
    .filter((ref) => ref.kind === kind && ref.recordId !== null)
    .map((ref) => ({ id: Number(ref.recordId), groupId: ref.groupId }));

  const comments = groupOf("comment");
  if (comments.length > 0) {
    const rows = (await sql`
      SELECT ec.id, e.group_id FROM expense_comments ec
      JOIN expenses e ON e.id = ec.expense_id
      WHERE ec.id = ANY(${idsBy(comments)}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const item of comments) if (found.get(item.id) === item.groupId) accessible.add(`comment:${item.id}`);
  }

  const receipts = groupOf("receipt");
  if (receipts.length > 0) {
    const rows = (await sql`
      SELECT a.id, e.group_id FROM attachments a
      JOIN expenses e ON e.id = a.expense_id
      WHERE a.id = ANY(${idsBy(receipts)}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const item of receipts) if (found.get(item.id) === item.groupId) accessible.add(`receipt:${item.id}`);
  }

  const messages = groupOf("message");
  if (messages.length > 0) {
    const rows = (await sql`
      SELECT m.id, m.channel, m.group_id FROM messages m
      WHERE m.id = ANY(${idsBy(messages)}::bigint[])
        AND (
          (m.channel = 'group' AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ${viewerId}
          ))
          OR (m.channel = 'dm' AND (m.dm_a = ${viewerId} OR m.dm_b = ${viewerId})
            AND EXISTS (SELECT 1 FROM friendships f WHERE f.user_a = m.dm_a AND f.user_b = m.dm_b))
        )`) ?? [];
    const found = new Map(rows.map((row) => [
      Number(row.id),
      row.channel === "dm" ? null : Number(row.group_id),
    ]));
    for (const item of messages) {
      if (found.has(item.id) && found.get(item.id) === item.groupId) accessible.add(`message:${item.id}`);
    }
  }

  const recurring = groupOf("recurring");
  if (recurring.length > 0) {
    const rows = (await sql`
      SELECT r.id, r.group_id FROM recurring_expenses r
      WHERE r.id = ANY(${idsBy(recurring)}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = r.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const item of recurring) if (found.get(item.id) === item.groupId) accessible.add(`recurring:${item.id}`);
  }

  const units = groupOf("unit");
  if (units.length > 0) {
    const rows = (await sql`
      SELECT u.id, u.group_id FROM group_units u
      WHERE u.id = ANY(${idsBy(units)}::bigint[])
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = u.group_id AND gm.user_id = ${viewerId})`) ?? [];
    const found = new Map(rows.map((row) => [Number(row.id), Number(row.group_id)]));
    for (const item of units) if (found.get(item.id) === item.groupId) accessible.add(`unit:${item.id}`);
  }

  const activity = groupOf("activity");
  if (activity.length > 0) {
    const rows = (await sql`
      SELECT a.id, a.group_id FROM activity a
      WHERE a.id = ANY(${idsBy(activity)}::bigint[])
        AND (
          (a.group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = a.group_id AND gm.user_id = ${viewerId}
          ))
          OR (a.group_id IS NULL AND (a.actor_id = ${viewerId} OR a.data->'visibleUserIds' ? ${viewerId}::text))
        )`) ?? [];
    const found = new Map(rows.map((row) => [
      Number(row.id),
      row.group_id === null ? null : Number(row.group_id),
    ]));
    for (const item of activity) {
      if (found.has(item.id) && found.get(item.id) === item.groupId) accessible.add(`activity:${item.id}`);
    }
  }

  const notifications = refs.filter((ref) => ref.kind === "notification" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (notifications.length > 0) {
    const rows = (await sql`
      SELECT n.id FROM notifications n
      WHERE n.id = ANY(${notifications}::bigint[]) AND n.user_id = ${viewerId} AND notification_visible(n)`) ?? [];
    for (const row of rows) accessible.add(`notification:${Number(row.id)}`);
  }

  const nudges = refs.filter((ref) => ref.kind === "nudge" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (nudges.length > 0) {
    const rows = (await sql`
      SELECT n.id FROM nudges n WHERE n.id = ANY(${nudges}::bigint[]) AND n.to_id = ${viewerId}`) ?? [];
    for (const row of rows) accessible.add(`nudge:${Number(row.id)}`);
  }
  const friendRequests = refs.filter((ref) => ref.kind === "friend_request" && ref.recordId !== null)
    .map((ref) => Number(ref.recordId));
  if (friendRequests.length > 0) {
    const rows = (await sql`
      SELECT fr.id FROM friend_requests fr
      WHERE fr.id = ANY(${friendRequests}::bigint[])
        AND (fr.from_id = ${viewerId} OR fr.to_id = ${viewerId})`) ?? [];
    for (const row of rows) accessible.add(`friend_request:${Number(row.id)}`);
  }
  return accessible;
}

export function sourceRefsToRefInfos(refs: SourceRef[]): RefInfo[] | null {
  const infos: RefInfo[] = [];
  for (const source of refs) {
    const parsed = parseRef(source.ref);
    if (!parsed) return null;
    if (parsed.kind === "group" && source.groupId !== parsed.id) return null;
    if (GROUP_REQUIRED.includes(parsed.kind) && source.groupId === null) return null;
    infos.push(refInfo(parsed.kind, parsed.id, source.ref, source.groupId));
  }
  return infos;
}

export async function resolveStoredSourceRefs(
  refs: SourceRef[],
  viewerId: number,
  verify: (entries: SourceRef[], viewer: number) => Promise<boolean> = sourceRefsAccessible
): Promise<SourceRef[] | null> {
  const groupsFor = new Map<RefKind, number[]>();
  for (const source of refs) {
    const parsed = parseRef(source.ref);
    if (!parsed) return null;
    if (source.groupId !== null) continue;
    if (!GROUP_REQUIRED.includes(parsed.kind) && parsed.kind !== "message" && parsed.kind !== "activity") continue;
    const ids = groupsFor.get(parsed.kind) ?? [];
    ids.push(parsed.id);
    groupsFor.set(parsed.kind, ids);
  }
  const resolved = new Map<string, { groupId: number | null; groupName: string | null }>();
  const neededExpenses = groupsFor.get("expense") ?? [];
  if (neededExpenses.length > 0) {
    const rows = (await sql`
      SELECT e.id, e.group_id, g.name AS group_name
      FROM expenses e
      JOIN groups g ON g.id = e.group_id
      JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${viewerId}
      WHERE e.id = ANY(${neededExpenses}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`expense:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededAdjustments = groupsFor.get("adjustment") ?? [];
  if (neededAdjustments.length > 0) {
    const rows = (await sql`
      SELECT go.id, go.group_id, g.name AS group_name
      FROM group_obligations go
      JOIN groups g ON g.id = go.group_id
      JOIN group_members gm ON gm.group_id = go.group_id AND gm.user_id = ${viewerId}
      WHERE go.id = ANY(${neededAdjustments}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`adjustment:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededComments = groupsFor.get("comment") ?? [];
  if (neededComments.length > 0) {
    const rows = (await sql`
      SELECT ec.id, e.group_id, g.name AS group_name
      FROM expense_comments ec
      JOIN expenses e ON e.id = ec.expense_id
      JOIN groups g ON g.id = e.group_id
      JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${viewerId}
      WHERE ec.id = ANY(${neededComments}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`comment:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededReceipts = groupsFor.get("receipt") ?? [];
  if (neededReceipts.length > 0) {
    const rows = (await sql`
      SELECT a.id, e.group_id, g.name AS group_name
      FROM attachments a
      JOIN expenses e ON e.id = a.expense_id
      JOIN groups g ON g.id = e.group_id
      JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${viewerId}
      WHERE a.id = ANY(${neededReceipts}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`receipt:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededRecurring = groupsFor.get("recurring") ?? [];
  if (neededRecurring.length > 0) {
    const rows = (await sql`
      SELECT r.id, r.group_id, g.name AS group_name
      FROM recurring_expenses r
      JOIN groups g ON g.id = r.group_id
      JOIN group_members gm ON gm.group_id = r.group_id AND gm.user_id = ${viewerId}
      WHERE r.id = ANY(${neededRecurring}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`recurring:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededUnits = groupsFor.get("unit") ?? [];
  if (neededUnits.length > 0) {
    const rows = (await sql`
      SELECT u.id, u.group_id, g.name AS group_name
      FROM group_units u
      JOIN groups g ON g.id = u.group_id
      JOIN group_members gm ON gm.group_id = u.group_id AND gm.user_id = ${viewerId}
      WHERE u.id = ANY(${neededUnits}::bigint[])`) ?? [];
    for (const row of rows) {
      resolved.set(`unit:${Number(row.id)}`, { groupId: Number(row.group_id), groupName: String(row.group_name) });
    }
  }
  const neededMessages = groupsFor.get("message") ?? [];
  if (neededMessages.length > 0) {
    const rows = (await sql`
      SELECT m.id, m.group_id, g.name AS group_name
      FROM messages m
      LEFT JOIN groups g ON g.id = m.group_id
      WHERE m.id = ANY(${neededMessages}::bigint[])
        AND (
          (m.channel = 'group' AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ${viewerId}
          ))
          OR (m.channel = 'dm' AND (m.dm_a = ${viewerId} OR m.dm_b = ${viewerId})
            AND EXISTS (SELECT 1 FROM friendships f WHERE f.user_a = m.dm_a AND f.user_b = m.dm_b))
        )`) ?? [];
    for (const row of rows) {
      resolved.set(`message:${Number(row.id)}`, {
        groupId: row.group_id === null ? null : Number(row.group_id),
        groupName: row.group_name === null ? null : String(row.group_name),
      });
    }
  }
  const neededActivity = groupsFor.get("activity") ?? [];
  if (neededActivity.length > 0) {
    const rows = (await sql`
      SELECT a.id, a.group_id, g.name AS group_name
      FROM activity a
      LEFT JOIN groups g ON g.id = a.group_id
      WHERE a.id = ANY(${neededActivity}::bigint[])
        AND (
          (a.group_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = a.group_id AND gm.user_id = ${viewerId}
          ))
          OR (a.group_id IS NULL AND (a.actor_id = ${viewerId} OR a.data->'visibleUserIds' ? ${viewerId}::text))
        )`) ?? [];
    for (const row of rows) {
      resolved.set(`activity:${Number(row.id)}`, {
        groupId: row.group_id === null ? null : Number(row.group_id),
        groupName: row.group_name === null ? null : String(row.group_name),
      });
    }
  }
  const out: SourceRef[] = [];
  for (const source of refs) {
    const parsed = parseRef(source.ref);
    if (!parsed) return null;
    if (parsed.kind === "group") {
      out.push({ ...source, groupId: parsed.id });
      continue;
    }
    if ((GROUP_REQUIRED.includes(parsed.kind) || parsed.kind === "message" || parsed.kind === "activity") && source.groupId === null) {
      if (parsed.kind === "message" || parsed.kind === "activity") {
        const found = resolved.get(`${parsed.kind}:${parsed.id}`);
        if (!found) return null;
        out.push({ ...source, groupId: found.groupId, ...(found.groupName ? { groupName: found.groupName } : {}) });
        continue;
      }
      const found = resolved.get(`${parsed.kind}:${parsed.id}`);
      if (!found) return null;
      out.push({ ...source, groupId: found.groupId, groupName: found.groupName });
      continue;
    }
    out.push(source);
  }
  const merged = mergeSourceRefs(out);
  return (await verify(merged, viewerId)) ? merged : null;
}

export async function sourceRefsAccessible(refs: SourceRef[], viewerId: number): Promise<boolean> {
  if (refs.length === 0) return true;
  const infos = sourceRefsToRefInfos(refs);
  if (infos === null) return false;
  const accessible = await accessibleRefs(infos, viewerId);
  return infos.every((info) => accessible.has(info.ref));
}

export async function sourceRefsBatchAccessible(
  entries: (SourceRef[] | null)[],
  viewerId: number,
  knownMemberGroupIds?: ReadonlySet<number>
): Promise<boolean[]> {
  const infosByEntry = entries.map((entry) => entry === null ? null : sourceRefsToRefInfos(entry));
  const isKnownMemberGroup = (info: RefInfo) =>
    info.kind === "group" && info.recordId !== null && knownMemberGroupIds?.has(info.recordId) === true;
  const union = infosByEntry
    .flatMap((infos) => infos ?? [])
    .filter((info) => info.kind !== "person" && !isKnownMemberGroup(info));
  const accessible = union.length > 0 ? await accessibleRefs(union, viewerId) : new Set<string>();
  return infosByEntry.map((infos) => infos !== null && infos.every((info) =>
    info.kind === "person" || isKnownMemberGroup(info) || accessible.has(info.ref)));
}

export async function sourceRefsBatchAccessibleStrict(
  entries: (SourceRef[] | null)[],
  viewerId: number
): Promise<boolean[]> {
  const infosByEntry = entries.map((entry) => entry === null ? null : sourceRefsToRefInfos(entry));
  const union = infosByEntry.flatMap((infos) => infos ?? []);
  const accessible = union.length > 0 ? await accessibleRefs(union, viewerId) : new Set<string>();
  return infosByEntry.map((infos) => infos !== null && infos.every((info) => accessible.has(info.ref)));
}

function recordTitle(label: string): string {
  return label
    .replace(/\s*\([^()]*\)\s*$/, "")
    .replace(/,\s*paid by\b.*$/i, "")
    .trim();
}

function normalizedWords(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const LIST_PREFIX = /^[ \t]*(?:(?:[-*+])|(?:\d+[.)])|(?:#{1,6}))?[ \t]*$/;
const BULLET_PREFIX = /^[ \t]*(?:(?:[-*+])|(?:\d+[.)]))\s+/;

function followsColonList(text: string, offset: number): boolean {
  const before = text.slice(0, offset);
  let start = 0;
  const boundary = /[.!?](?=\s|$)|\n/g;
  let match = boundary.exec(before);
  while (match) {
    start = match.index + 1;
    match = boundary.exec(before);
  }
  const segment = before.slice(start).replace(new RegExp(MARKER.source, "g"), "");
  const colon = segment.lastIndexOf(":");
  return colon >= 0 && /^[\s,]*(?:and\s+)?[\s,]*$/i.test(segment.slice(colon + 1));
}

function markerTitle(text: string, offset: number, title: string, parenthesize = true): string {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const linePrefix = text.slice(lineStart, offset);
  if (LIST_PREFIX.test(linePrefix)) return title;
  if (followsColonList(text, offset)) return title;
  const needle = normalizedWords(title);
  if (!needle) return "";
  const scoped = BULLET_PREFIX.test(linePrefix)
    ? linePrefix
    : (() => {
      const before = text.slice(0, offset);
      let start = 0;
      const boundary = /[.!?](?=\s|$)/g;
      let match = boundary.exec(before);
      while (match) {
        start = match.index + 1;
        match = boundary.exec(before);
      }
      return before.slice(start);
    })();
  if (` ${normalizedWords(scoped)} `.includes(` ${needle} `)) return "";
  if (!parenthesize) {
    const before = normalizedWords(text.slice(Math.max(0, offset - 40), offset));
    return ` ${before} `.includes(` ${needle} `) ? "" : title;
  }
  return ` (${title})`;
}

export function renderAnswerMarkers(
  text: string,
  returned: Map<string, RefInfo>,
  accessible: Set<string>,
  subjects: {
    id: string;
    recordKind?: string;
    recordId?: number;
    title: string;
    href?: string;
    group: { id: number; name: string } | null;
    render?: string;
  }[] = []
): RenderedAnswer {
  const links: DebtEvidenceLink[] = [];
  const seen = new Set<string>();
  const bySubjectId = new Map<string, (typeof subjects)[number]>();
  for (const subject of subjects) {
    bySubjectId.set(subject.id.toLowerCase(), subject);
  }
  const addSubjectLink = (subject: (typeof subjects)[number]) => {
    if (!subject.recordKind || subject.recordId === undefined || !subject.href) return;
    const key = `${subject.recordKind}:${subject.href}:${subject.recordId}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({
      kind: evidenceKind(subject.recordKind as RefKind),
      label: subject.title,
      href: subject.href,
      recordId: subject.recordId,
      groupId: subject.group?.id ?? null,
      groupName: subject.group?.name ?? null,
    });
  };
  const withSubjects = text.replace(/\[\[(?:subject:)?([a-z]\w{1,12})\]\]/gi, (marker, rawId: string, offset: number) => {
    const subject = bySubjectId.get(String(rawId).toLowerCase());
    if (!subject) return "";
    if (subject.recordKind && subject.recordId !== undefined && !accessible.has(`${subject.recordKind}:${subject.recordId}`)) return "";
    addSubjectLink(subject);
    return markerTitle(text, offset, subject.render ?? subject.title);
  });
  const body = withSubjects.replace(MARKER, (marker, kind: string, rawId: string, offset: number) => {
    const ref = `${kind}:${rawId}`;
    const info = returned.get(ref);
    if (!info || !accessible.has(ref)) return "";
    const key = `${info.kind}:${info.href}:${info.recordId ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      links.push({
        kind: evidenceKind(info.kind),
        label: info.label,
        href: info.href,
        recordId: info.recordId,
        groupId: info.groupId,
        groupName: info.groupName ?? null,
      });
    }
    const title = recordTitle(info.label);
    if (!title) return "";
    const parenthesize = kind === "expense" || kind === "payment" || kind === "adjustment" || kind === "receipt";
    return markerTitle(withSubjects, offset, title, parenthesize);
  });
  return {
    body: body
      .replace(/[ \t]+/g, " ")
      .replace(/[ \t]+([.,;!?:)])/g, "$1")
      .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .trim(),
    links,
  };
}

export function collectRefs(value: unknown): RefInfo[] {
  if (!value || typeof value !== "object") return [];
  const raw = (value as { refs?: unknown }).refs;
  if (!Array.isArray(raw)) return [];
  const out: RefInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.ref !== "string") continue;
    const parsed = parseRef(candidate.ref);
    if (!parsed) continue;
    const kind = parsed.kind;
    const groupId = candidate.groupId === null || candidate.groupId === undefined
      ? kind === "group" ? parsed.id : null
      : Number(candidate.groupId);
    const info: RefInfo = {
      ref: candidate.ref,
      kind,
      label: typeof candidate.label === "string" ? candidate.label : candidate.ref,
      href: typeof candidate.href === "string" ? candidate.href : refHref(kind, parsed.id, groupId),
      recordId: parsed.id,
      groupId,
    };
    if (typeof candidate.groupName === "string") info.groupName = candidate.groupName;
    out.push(info);
  }
  return out;
}

function evidenceKindName(kind: string): RefKind | null {
  if (kind === "repayment") return "payment";
  if ((REF_KIND_PATTERN.split("|") as string[]).includes(kind)) return kind as RefKind;
  return null;
}

export function evidenceRef(item: EvidenceItem): RefInfo | null {
  const kind = evidenceKindName(item.kind);
  if (!kind || item.recordId === null) return null;
  return {
    ref: `${kind}:${item.recordId}`,
    kind,
    label: item.label,
    href: item.href,
    recordId: item.recordId,
    groupId: item.groupId,
    groupName: item.groupName,
  };
}

export function mergeMessageLinks(
  markerLinks: DebtEvidenceLink[],
  facts: { evidence?: EvidenceItem[] }[],
  accessible: Set<string>,
  cap = 12,
  extraLinks: DebtEvidenceLink[] = [],
  ledgerSuffixes: Record<string, string> = {}
): DebtEvidenceLink[] {
  const out: DebtEvidenceLink[] = [];
  const seen = new Set<string>();
  const add = (link: DebtEvidenceLink) => {
    const key = `${link.kind}:${link.href}:${link.recordId ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(link);
  };
  for (const link of markerLinks) {
    const parsed = storedLinkRef(link);
    if (!parsed) continue;
    if (parsed.kind !== "balances" && !accessible.has(`${parsed.kind}:${parsed.id}`)) continue;
    add(link);
  }
  for (const fact of facts) {
    for (const item of fact.evidence ?? []) {
      const ref = evidenceRef(item);
      if (!ref || !accessible.has(ref.ref)) continue;
      add({
        kind: evidenceKind(ref.kind),
        label: item.label,
        href: item.href,
        recordId: item.recordId,
        groupId: item.groupId,
        groupName: item.groupName,
      });
    }
  }
  for (const link of extraLinks) add(link);
  const container = (link: DebtEvidenceLink) => link.kind === "group" || link.kind === "person" || link.kind === "balances";
  const recordSuffixes = new Map<string, string>(Object.entries(ledgerSuffixes));
  for (const fact of facts) {
    for (const item of fact.evidence ?? []) {
      const ref = evidenceRef(item);
      const suffix = chipSuffix(item.label);
      if (ref && suffix && !recordSuffixes.has(`${ref.kind}:${ref.recordId}`)) {
        recordSuffixes.set(`${ref.kind}:${ref.recordId}`, suffix);
      }
    }
  }
  const ordered = [...out.filter((link) => !container(link)), ...out.filter(container)];
  return disambiguateChipLabels(ordered, recordSuffixes).slice(0, cap);
}

function chipSuffix(label: string): string | null {
  const match = /^(.*?)(,\s*paid by [^,()]+?(?:\s*\(\d+\))?)(\s*\([^()]*\))?$/.exec(label);
  return match ? match[2].trimEnd() : null;
}

function withoutChipSuffix(label: string): string {
  return label.replace(/,\s*paid by [^,()]+?(?:\s*\(\d+\))?(?=\s*\([^()]*\)|$)/, "");
}

function withChipSuffix(label: string, suffix: string): string {
  const trailing = /^(.*?)(\s+\([^()]*\))$/.exec(withoutChipSuffix(label));
  return trailing ? `${trailing[1]}${suffix}${trailing[2]}` : `${withoutChipSuffix(label)}${suffix}`;
}

function disambiguateChipLabels(
  links: DebtEvidenceLink[],
  suffixes: Map<string, string>
): DebtEvidenceLink[] {
  const groups = new Map<string, DebtEvidenceLink[]>();
  for (const link of links) {
    const keys = groups.get(link.label) ?? [];
    keys.push(link);
    groups.set(link.label, keys);
  }
  const replacements = new Map<DebtEvidenceLink, string>();
  for (const group of groups.values()) {
    const records = new Set(group.map((link) => `${link.kind}:${link.recordId ?? link.href}`));
    if (group.length < 2 || records.size < 2) continue;
    const ordered = [...group].sort((left, right) =>
      (left.recordId ?? Number.MAX_SAFE_INTEGER) - (right.recordId ?? Number.MAX_SAFE_INTEGER) ||
      left.href.localeCompare(right.href)
    );
    const named = ordered.map((link) => suffixes.get(`${link.kind}:${link.recordId ?? ""}`) ?? null);
    const counts = new Map<string, number>();
    for (const suffix of named) {
      if (!suffix) continue;
      const base = suffix.replace(/\s*\(\d+\)$/, "");
      counts.set(base, (counts.get(base) ?? 0) + 1);
    }
    const used = new Map<string, number>();
    ordered.forEach((link, index) => {
      let suffix = named[index];
      if (suffix) {
        const base = suffix.replace(/\s*\(\d+\)$/, "");
        if ((counts.get(base) ?? 0) > 1) {
          const ordinal = (used.get(base) ?? 0) + 1;
          used.set(base, ordinal);
          suffix = `${base} (${ordinal})`;
        }
      } else {
        suffix = ` (${index + 1})`;
      }
      replacements.set(link, withChipSuffix(link.label, suffix));
    });
  }
  return links.map((link) => {
    const label = replacements.get(link);
    return label === undefined ? link : { ...link, label };
  });
}

const NAMED_KINDS = new Set<RefKind>(["expense", "recurring", "unit", "group"]);
const QUOTED_KINDS = new Set<RefKind>(["message", "comment"]);

function normalizedPhrase(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function phraseInText(text: string, phrase: string): boolean {
  const cleaned = normalizedPhrase(phrase);
  if (cleaned.length < 3) return false;
  return ` ${text} `.includes(` ${cleaned} `);
}

function bodyInText(text: string, body: string): boolean {
  const words = normalizedPhrase(body).split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.length < 5) return ` ${text} `.includes(` ${words.join(" ")} `);
  for (let length = words.length; length >= 5; length--) {
    for (let start = 0; start + length <= words.length; start++) {
      if (` ${text} `.includes(` ${words.slice(start, start + length).join(" ")} `)) return true;
    }
  }
  return false;
}

export function namedRecordLinks(
  answer: string,
  returned: RefInfo[],
  accessible: Set<string>,
  cap = 12
): DebtEvidenceLink[] {
  const text = normalizedPhrase(answer);
  if (!text) return [];
  const out: DebtEvidenceLink[] = [];
  const seen = new Set<string>();
  for (const ref of returned) {
    if (ref.recordId === null || !accessible.has(ref.ref)) continue;
    let matched = false;
    if (NAMED_KINDS.has(ref.kind)) {
      matched = [ref.title, ref.name, ref.label, ref.label.replace(/\s*\([^)]*\)\s*$/, "")].some((value) =>
        typeof value === "string" && phraseInText(text, value)
      );
    } else if (QUOTED_KINDS.has(ref.kind)) {
      matched = typeof ref.body === "string" && bodyInText(text, ref.body);
    }
    if (!matched) continue;
    const key = `${ref.kind}:${ref.href}:${ref.recordId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: evidenceKind(ref.kind),
      label: ref.label,
      href: ref.href,
      recordId: ref.recordId,
      groupId: ref.groupId,
      groupName: ref.groupName ?? null,
    });
    if (out.length >= cap) break;
  }
  return out;
}
