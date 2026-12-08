import { sql } from "./db";
import {
  buildFriendObligations,
  directSettlementsQuery,
  friendGroupRowsQuery,
  pairwiseFriendObligations,
} from "./balances";
import type { FriendObligation } from "./balances";
import { loadRelationship, RelationshipState } from "./relationships";
import { loadVisibleSettlementHistory } from "./settlements";

export interface PersonProfile {
  person: {
    id: number;
    displayName: string;
    username: string;
  };
  relationship: RelationshipState;
  isFriend?: boolean;
  request: null | {
    id: number;
    direction: "incoming" | "outgoing";
    createdAt: string;
  };
  sharedGroups: {
    id: number;
    name: string;
    currency: string;
  }[];
  netByCurrency: Record<string, number>;
  obligations: FriendObligation[];
  recentExpenses: {
    id: number;
    groupId: number;
    groupName: string;
    title: string;
    amountCents: number;
    viewerShareCents: number;
    currency: string;
    unitId: number | null;
    unitName: string | null;
    date: string;
    payerId: number;
    payerName: string;
  }[];
  recentPayments: {
    id: number;
    groupId: number | null;
    groupName: string | null;
    payerId: number;
    payerName: string;
    recipientId: number;
    recipientName: string;
    amountCents: number;
    currency: string;
    unitId: number | null;
    unitName: string | null;
    date: string;
    note: string;
  }[];
  canChat: boolean;
  canSettleDirectly: boolean;
  canNudge: boolean;
  canRequestFriend: boolean;
  canRemoveFriend: boolean;
}

export function personProfileQueries(viewerId: ReturnType<typeof sql>, personId: number) {
  return [
    sql`SELECT id, display_name, username FROM users WHERE id = ${personId}`,
    sql`
      SELECT 1 FROM friendships
      WHERE user_a = LEAST(${viewerId}, ${personId}::bigint)
        AND user_b = GREATEST(${viewerId}, ${personId}::bigint)`,
    sql`
      SELECT g.id, g.name, g.currency
      FROM group_members me
      JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${personId}
      JOIN groups g ON g.id = me.group_id
      WHERE me.user_id = ${viewerId} AND ${viewerId} <> ${personId}
      ORDER BY g.name`,
    sql`
      SELECT id, from_id, to_id, created_at
      FROM friend_requests
      WHERE ${viewerId} <> ${personId}
        AND ((from_id = ${viewerId} AND to_id = ${personId})
          OR (from_id = ${personId} AND to_id = ${viewerId}))
      ORDER BY id DESC LIMIT 1`,
    friendGroupRowsQuery(viewerId, personId),
    directSettlementsQuery(viewerId, personId),
    sql`
      SELECT e.id, e.group_id, g.name AS group_name, e.title, e.converted_cents,
        (SELECT es.share_cents FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${viewerId}) AS viewer_share_cents,
        g.currency,
        e.unit_id, gu.name AS unit_name,
        e.expense_date, e.payer_id, p.display_name AS payer_name
      FROM expenses e
      JOIN groups g ON g.id = e.group_id
      LEFT JOIN group_units gu ON gu.id = e.unit_id
      JOIN users p ON p.id = e.payer_id
      WHERE e.group_id IN (
        SELECT me.group_id
        FROM group_members me
        JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${personId}
        WHERE me.user_id = ${viewerId} AND ${viewerId} <> ${personId}
      )
        AND (
          e.payer_id = ${personId}
          OR EXISTS (
            SELECT 1 FROM expense_shares es
            WHERE es.expense_id = e.id AND es.user_id = ${personId} AND es.share_cents > 0
          )
        )
      ORDER BY e.expense_date DESC, e.id DESC
      LIMIT 20`,
    sql`
      WITH is_friend AS (
        SELECT EXISTS (
          SELECT 1 FROM friendships
          WHERE user_a = LEAST(${viewerId}, ${personId}::bigint)
            AND user_b = GREATEST(${viewerId}, ${personId}::bigint)
        ) AS ok
      ),
      shared_groups AS (
        SELECT me.group_id
        FROM group_members me
        JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${personId}
        WHERE me.user_id = ${viewerId} AND ${viewerId} <> ${personId}
      )
      SELECT s.id, s.group_id, g.name AS group_name, s.payer_id, p.display_name AS payer_name,
        s.recipient_id, r.display_name AS recipient_name, s.amount_cents, s.currency,
        s.unit_id, gu.name AS unit_name,
        s.settled_date, s.note
      FROM settlements s
      LEFT JOIN groups g ON g.id = s.group_id
      LEFT JOIN group_units gu ON gu.id = s.unit_id
      JOIN users p ON p.id = s.payer_id
      JOIN users r ON r.id = s.recipient_id
      WHERE (
        (${viewerId} = ${personId} AND (s.payer_id = ${viewerId} OR s.recipient_id = ${viewerId}))
        OR (
          ${viewerId} <> ${personId}
          AND ((s.payer_id = ${viewerId} AND s.recipient_id = ${personId})
            OR (s.payer_id = ${personId} AND s.recipient_id = ${viewerId}))
          AND ((s.group_id IS NULL AND (SELECT ok FROM is_friend))
            OR s.group_id IN (SELECT group_id FROM shared_groups))
        )
      )
      ORDER BY s.settled_date DESC, s.id DESC
      LIMIT 20`,
  ];
}

export function buildPersonProfile(
  viewerId: number,
  personId: number,
  rows: Record<string, unknown>[][]
): PersonProfile | null {
  const [users, friendship, sharedGroups, requestRows, groupBalanceRows, directRows, recentExpenses, recentPayments] = rows;
  if (users.length === 0) return null;

  const person = {
    id: Number(users[0].id),
    displayName: users[0].display_name as string,
    username: users[0].username as string,
  };

  const isSelf = viewerId === personId;
  const isFriend = !isSelf && friendship.length > 0;
  const hasSharedGroup = !isSelf && sharedGroups.length > 0;
  const hasPendingRequest = !isSelf && requestRows.length > 0;
  let relationship: RelationshipState = "none";
  if (isSelf) relationship = "self";
  else if (isFriend) relationship = "friend";
  else if (hasSharedGroup) relationship = "shared-group";
  else if (hasPendingRequest) relationship = "pending";

  if (relationship === "none") return null;

  const request = hasPendingRequest
    ? {
        id: Number(requestRows[0].id),
        direction: Number(requestRows[0].from_id) === viewerId ? ("outgoing" as const) : ("incoming" as const),
        createdAt: requestRows[0].created_at as string,
      }
    : null;

  if (relationship === "pending") {
    return {
      person,
      relationship,
      request,
      sharedGroups: [],
      netByCurrency: {},
      obligations: [],
      recentExpenses: [],
      recentPayments: [],
      canChat: false,
      canSettleDirectly: false,
      canNudge: false,
      canRequestFriend: false,
      canRemoveFriend: false,
    };
  }

  const obligations = isSelf
    ? []
    : (buildFriendObligations(groupBalanceRows, directRows, viewerId, personId).get(personId) ?? []);
  const netByCurrency = obligations.reduce<Record<string, number>>((net, obligation) => {
    if (obligation.kind === "unit") return net;
    net[obligation.currency] = (net[obligation.currency] ?? 0) + obligation.netCents;
    if (net[obligation.currency] === 0) delete net[obligation.currency];
    return net;
  }, {});

  return {
    person,
    relationship,
    request,
    sharedGroups: sharedGroups.map((g) => ({
      id: Number(g.id),
      name: g.name as string,
      currency: g.currency as string,
    })),
    netByCurrency,
    obligations,
    recentExpenses: recentExpenses.map((e) => ({
      id: Number(e.id),
      groupId: Number(e.group_id),
      groupName: e.group_name as string,
      title: e.title as string,
      amountCents: Number(e.converted_cents),
      viewerShareCents: Number(e.viewer_share_cents ?? 0),
      currency: e.currency as string,
      unitId: e.unit_id === null ? null : Number(e.unit_id),
      unitName: (e.unit_name as string | null) ?? null,
      date: e.expense_date as string,
      payerId: Number(e.payer_id),
      payerName: e.payer_name as string,
    })),
    recentPayments: recentPayments.map((s) => ({
      id: Number(s.id),
      groupId: s.group_id === null ? null : Number(s.group_id),
      groupName: (s.group_name as string | null) ?? null,
      payerId: Number(s.payer_id),
      payerName: s.payer_name as string,
      recipientId: Number(s.recipient_id),
      recipientName: s.recipient_name as string,
      amountCents: Number(s.amount_cents),
      currency: s.currency as string,
      unitId: s.unit_id === null || s.unit_id === undefined ? null : Number(s.unit_id),
      unitName: (s.unit_name as string | null) ?? null,
      date: s.settled_date as string,
      note: s.note as string,
    })),
    canChat: isFriend,
    canSettleDirectly: isFriend,
    canNudge: isFriend || hasSharedGroup,
    canRequestFriend: hasSharedGroup && !isFriend && !hasPendingRequest,
    canRemoveFriend: isFriend && obligations.length === 0,
  };
}

export async function loadPersonProfile(viewerId: number, personId: number): Promise<PersonProfile | null> {
  // The user row and the relationship both depend only on the two ids — load them
  // in parallel instead of serially.
  const [users, rel] = await Promise.all([
    sql`SELECT id, display_name, username FROM users WHERE id = ${personId}`,
    loadRelationship(viewerId, personId),
  ]);
  if (users.length === 0) return null;

  const person = {
    id: Number(users[0].id),
    displayName: users[0].display_name,
    username: users[0].username,
  };

  const { relationship, isSelf, isFriend, request, sharedGroups, capabilities } = rel;

  if (relationship === "none") return null;

  if (relationship === "pending") {
    return {
      person,
      relationship,
      request,
      sharedGroups: [],
      netByCurrency: {},
      obligations: [],
      recentExpenses: [],
      recentPayments: [],
      canChat: false,
      canSettleDirectly: false,
      canNudge: false,
      canRequestFriend: false,
      canRemoveFriend: false,
    };
  }

  const groupIds = sharedGroups.map((g) => Number(g.id));

  // Obligations, expenses, and payment history can load at the same time.
  const [obligations, recentExpenses, recentPayments] = await Promise.all([
    isSelf ? Promise.resolve([] as FriendObligation[]) : pairwiseFriendObligations(viewerId, personId),
    groupIds.length === 0 ? Promise.resolve([] as Record<string, unknown>[]) : sql`
    SELECT e.id, e.group_id, g.name AS group_name, e.title, e.converted_cents,
      (SELECT es.share_cents FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${viewerId}) AS viewer_share_cents,
      g.currency,
      e.unit_id, gu.name AS unit_name,
      e.expense_date, e.payer_id, p.display_name AS payer_name
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    JOIN users p ON p.id = e.payer_id
    WHERE e.group_id = ANY(${groupIds})
      AND (
        e.payer_id = ${personId}
        OR EXISTS (
          SELECT 1 FROM expense_shares es
          WHERE es.expense_id = e.id AND es.user_id = ${personId} AND es.share_cents > 0
        )
      )
    ORDER BY e.expense_date DESC, e.id DESC
    LIMIT 20`,
    loadVisibleSettlementHistory({ viewerId, personId, isSelf, isFriend, groupIds }),
  ]);
  const netByCurrency = obligations.reduce<Record<string, number>>((net, obligation) => {
    if (obligation.kind === "unit") return net;
    net[obligation.currency] = (net[obligation.currency] ?? 0) + obligation.netCents;
    if (net[obligation.currency] === 0) delete net[obligation.currency];
    return net;
  }, {});

  return {
    person,
    relationship,
    request,
    sharedGroups: sharedGroups.map((g) => ({
      id: Number(g.id),
      name: g.name,
      currency: g.currency,
    })),
    netByCurrency,
    obligations,
    recentExpenses: recentExpenses.map((e) => ({
      id: Number(e.id),
      groupId: Number(e.group_id),
      groupName: e.group_name,
      title: e.title,
      amountCents: Number(e.converted_cents),
      viewerShareCents: Number(e.viewer_share_cents ?? 0),
      currency: e.currency,
      unitId: e.unit_id === null ? null : Number(e.unit_id),
      unitName: (e.unit_name as string | null) ?? null,
      date: e.expense_date,
      payerId: Number(e.payer_id),
      payerName: e.payer_name,
    })),
    recentPayments,
    ...capabilities(obligations.length > 0),
  };
}
