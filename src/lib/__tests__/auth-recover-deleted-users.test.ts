import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type SqlFragment = {
  __sql: true;
  text: string;
  values: unknown[];
};

type SqlPromise = SqlFragment & PromiseLike<Record<string, unknown>[]>;

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  invite_code: string;
  deleted_at: string | null;
}

interface RecoveryCodeRow {
  id: number;
  user_id: number;
  code_hash: string;
  used_at: string | null;
}

interface SessionRow {
  token: string;
  user_id: number;
}

interface GroupRow {
  id: number;
  name: string;
  invite_code: string;
}

interface FriendRequestRow {
  id: number;
  from_id: number;
  to_id: number;
}

interface FriendshipRow {
  user_a: number;
  user_b: number;
}

function extractCte(norm: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s+AS\\s+(?:MATERIALIZED\\s+)?\\(`, "i");
  const match = re.exec(norm);
  if (!match) return "";
  let depth = 1;
  let i = match.index + match[0].length;
  const start = i;
  while (i < norm.length && depth > 0) {
    if (norm[i] === "(") depth++;
    else if (norm[i] === ")") depth--;
    i++;
  }
  return depth === 0 ? norm.slice(start, i - 1).trim() : "";
}

function isParenthesizedUnderResetUser(whereClause: string): boolean {
  const prefix = /^EXISTS\s*\(\s*SELECT 1 FROM reset_user\s*\)\s+AND\s+\(/i.exec(whereClause);
  if (!prefix) return false;
  let depth = 1;
  let i = prefix[0].length;
  while (i < whereClause.length && depth > 0) {
    if (whereClause[i] === "(") depth++;
    else if (whereClause[i] === ")") depth--;
    i++;
  }
  if (depth !== 0 || whereClause.slice(i).trim() !== "") return false;
  const inner = whereClause.slice(prefix[0].length, i - 1);
  return /user_id\s*=\s*\(\s*SELECT id FROM reset_user\s*\)/i.test(inner) &&
    /\bOR\b[\s\S]*token\s*=\s*\$\d+/i.test(inner);
}

const { sql, db, jar, setCalls, onAfterRecoverRead } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const setCalls: Array<{ name: string; value: string }> = [];
  let afterRecoverReadHook: (() => void) | null = null;

  const db = {
    users: [] as UserRow[],
    recoveryCodes: [] as RecoveryCodeRow[],
    sessions: [] as SessionRow[],
    groups: [] as GroupRow[],
    groupMembers: [] as Array<{ group_id: number; user_id: number }>,
    friendRequests: [] as FriendRequestRow[],
    friendships: [] as FriendshipRow[],
    activity: [] as Array<{ actor_id: number; type: string }>,
    lastPriorTokenParam: undefined as unknown,
    nextUserId: 100,
    nextRequestId: 100,
  };

  function deleteSessionToken(token: string) {
    db.sessions = db.sessions.filter((s) => s.token !== token);
  }

  function deleteUserSessions(userId: number) {
    db.sessions = db.sessions.filter((s) => s.user_id !== userId);
  }

  function buildFragment(strings: TemplateStringsArray, values: unknown[]): SqlFragment {
    let text = "";
    const flatValues: unknown[] = [];
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) {
        const value = values[i];
        if (value && typeof value === "object" && "__sql" in value) {
          const nested = value as SqlFragment;
          let shifted = nested.text;
          const offset = flatValues.length;
          if (offset > 0) {
            shifted = shifted.replace(/\$(\d+)/g, (_, idx) => `$${Number(idx) + offset}`);
          }
          text += shifted;
          flatValues.push(...nested.values);
        } else {
          flatValues.push(value);
          text += `$${flatValues.length}`;
        }
      }
    }
    return { __sql: true, text, values: flatValues };
  }

  function findUserBySessionToken(token: unknown): UserRow | undefined {
    if (typeof token !== "string") return undefined;
    const sess = db.sessions.find((s) => s.token === token);
    if (!sess) return undefined;
    return db.users.find((u) => u.id === sess.user_id && u.deleted_at === null);
  }

  function execute(frag: SqlFragment): Record<string, unknown>[] {
    const { text, values } = frag;
    const norm = text.replace(/\s+/g, " ").trim();

    if (/^INSERT INTO auth_rate_limits/i.test(norm)) {
      return [{ attempts: 1 }];
    }
    if (/^DELETE FROM auth_rate_limits/i.test(norm)) {
      return [];
    }
    if (/^SELECT pg_advisory_xact_lock/i.test(norm) || /^SELECT 1$/i.test(norm)) {
      return [{ ok: 1 }];
    }
    if (/WITH request_row AS \(/i.test(norm) && /pg_advisory_xact_lock/i.test(norm)) {
      return [];
    }
    if (/WITH RECURSIVE existing_members AS MATERIALIZED \(/i.test(norm) && /SELECT count\(\*\) FROM pair_locks$/i.test(norm)) {
      const existingMembersCte = extractCte(norm, "existing_members");
      if (!/deleted_at IS NULL/i.test(existingMembersCte)) {
        throw new Error("existing_members lock query omitted deleted_at IS NULL");
      }
      return [{ count: "0" }];
    }

    if (/FROM \(\(SELECT s\.user_id FROM sessions s JOIN users u/i.test(norm) && /u\.invite_code/i.test(norm)) {
      const user = findUserBySessionToken(values[0]);
      if (!user) return [];
      return [{
        id: String(user.id),
        username: user.username,
        display_name: user.display_name,
        invite_code: user.invite_code,
      }];
    }

    if (/^SELECT g\.id, g\.name, EXISTS \(SELECT 1 FROM group_members/i.test(norm)) {
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      const code = String(values[values.length - 1]);
      const group = db.groups.find((g) => g.invite_code === code);
      if (!group) return [];
      const isMember = !!viewer && db.groupMembers.some((m) => m.group_id === group.id && m.user_id === viewer.id);
      return [{ id: String(group.id), name: group.name, is_member: isMember }];
    }

    if (/^SELECT id, password_hash FROM users WHERE lower\(username\) = lower\(\$\d+\)/i.test(norm)) {
      const filtersDeleted = /deleted_at IS NULL/i.test(norm);
      const username = String(values[0]).toLowerCase();
      const user = db.users.find(
        (u) => u.username.toLowerCase() === username && (!filtersDeleted || u.deleted_at === null),
      );
      return user ? [{ id: String(user.id), password_hash: user.password_hash }] : [];
    }

    if (/^SELECT id FROM users WHERE lower\(username\) = lower\(\$\d+\)/i.test(norm)) {
      const filtersDeleted = /deleted_at IS NULL/i.test(norm);
      const username = String(values[0]).toLowerCase();
      const user = db.users.find(
        (u) => u.username.toLowerCase() === username && (!filtersDeleted || u.deleted_at === null),
      );
      return user ? [{ id: String(user.id) }] : [];
    }

    if (/FROM recovery_codes rc WHERE rc\.user_id = \(\s*SELECT id FROM users/i.test(norm)) {
      const filtersDeleted = /deleted_at IS NULL/i.test(norm);
      const username = String(values[0]).toLowerCase();
      const user = db.users.find(
        (u) => u.username.toLowerCase() === username && (!filtersDeleted || u.deleted_at === null),
      );
      if (!user) return [];
      return db.recoveryCodes
        .filter((rc) => rc.user_id === user.id && rc.used_at === null)
        .map((rc) => ({ id: String(rc.id), code_hash: rc.code_hash }));
    }

    if (/WITH consumed AS \(\s*UPDATE recovery_codes SET used_at = now\(\)/i.test(norm)) {
      const matchId = Number(values[0]);
      const userId = Number(values[1]);
      const consumedCte = extractCte(norm, "consumed");
      const resetUserCte = extractCte(norm, "reset_user");
      const deletedSessionsCte = extractCte(norm, "deleted_sessions");
      const createdSessionCte = extractCte(norm, "created_session");

      const consumedFiltersDeleted = /deleted_at IS NULL/i.test(consumedCte);
      const resetUserFiltersDeleted = /deleted_at IS NULL/i.test(resetUserCte);
      const passwordHash = String(values.find((v) => typeof v === "string" && v.startsWith("scrypt:")) ?? "");

      const whereClause = deletedSessionsCte.match(/WHERE\s+([\s\S]+)$/i)?.[1].trim() ?? "";
      const scopedPriorToken = isParenthesizedUnderResetUser(whereClause);
      const priorTokenMatch = whereClause.match(/token\s*=\s*\$(\d+)/i);
      const priorTokenVal = priorTokenMatch ? values[Number(priorTokenMatch[1]) - 1] : undefined;
      db.lastPriorTokenParam = priorTokenVal;

      const newTokenMatch = createdSessionCte.match(/SELECT \$(\d+), id/i);
      const newTokenVal = newTokenMatch ? String(values[Number(newTokenMatch[1]) - 1]) : "";

      const targetUser = db.users.find((u) => u.id === userId);
      const codeRow = db.recoveryCodes.find(
        (rc) => rc.id === matchId && rc.user_id === userId && rc.used_at === null,
      );
      const consumedOk =
        !!codeRow && !!targetUser && (!consumedFiltersDeleted || targetUser.deleted_at === null);
      const resetOk =
        consumedOk && (!resetUserFiltersDeleted || targetUser.deleted_at === null);

      if (consumedOk && codeRow) {
        codeRow.used_at = "2026-12-25T16:30:00Z";
      }

      if (resetOk && targetUser) {
        targetUser.password_hash = passwordHash;
        deleteUserSessions(userId);
        if (typeof priorTokenVal === "string") {
          deleteSessionToken(priorTokenVal);
        }
        db.sessions.push({ token: newTokenVal, user_id: userId });
        return [{ id: String(userId), token: newTokenVal }];
      }

      // Mirror real SQL precedence: without EXISTS (SELECT 1 FROM reset_user) AND (... OR token = $N),
      // an unparenthesized OR token = $N revokes the caller's session even when reset_user is empty.
      if (!scopedPriorToken && typeof priorTokenVal === "string") {
        deleteSessionToken(priorTokenVal);
      }
      return [];
    }

    if (/^SELECT id FROM users WHERE invite_code = \$\d+/i.test(norm)) {
      const filtersDeleted = /deleted_at IS NULL/i.test(norm);
      const code = String(values[0]);
      const inviter = db.users.find(
        (u) => u.invite_code === code && (!filtersDeleted || u.deleted_at === null),
      );
      return inviter ? [{ id: String(inviter.id) }] : [];
    }

    if (/^SELECT id FROM groups WHERE invite_code = \$\d+/i.test(norm)) {
      const code = String(values[0]);
      const group = db.groups.find((g) => g.invite_code === code);
      return group ? [{ id: String(group.id) }] : [];
    }

    // Username uniqueness must stay unfiltered because users_lower_username_idx includes soft-deleted rows.
    if (/^SELECT 1 FROM users WHERE lower\(username\) = lower\(\$\d+\)/i.test(norm)) {
      const filtersDeleted = /deleted_at IS NULL/i.test(norm);
      const username = String(values[0]).toLowerCase();
      const existing = db.users.find(
        (u) => u.username.toLowerCase() === username && (!filtersDeleted || u.deleted_at === null),
      );
      return existing ? [{ "?column?": 1 }] : [];
    }

    if (/INSERT INTO users \(username, display_name, password_hash, invite_code\)/i.test(norm)) {
      const username = String(values[0]).toLowerCase();
      const isGroupJoin = /group_state AS \(/i.test(norm);
      const isInviterSignup = /inviter_state AS \(/i.test(norm) || (/INSERT INTO friendships/i.test(norm) && !isGroupJoin);

      if (isGroupJoin) {
        const joinGroupId = Number(values[4]);
        const groupExists = db.groups.some((g) => g.id === joinGroupId);
        if (!groupExists) return [{ id: null, group_exists: false }];
        if (db.users.some((u) => u.username.toLowerCase() === username)) {
          return [{ id: null, group_exists: true }];
        }
        const newUser: UserRow = {
          id: db.nextUserId++,
          username,
          display_name: String(values[1]),
          password_hash: String(values[2]),
          invite_code: String(values[3]),
          deleted_at: null,
        };
        db.users.push(newUser);
        const existingMembersCte = extractCte(norm, "existing_members");
        const filtersDeletedMembers = /deleted_at IS NULL/i.test(existingMembersCte);
        const members = db.groupMembers
          .filter((m) => m.group_id === joinGroupId && m.user_id !== newUser.id)
          .map((m) => db.users.find((u) => u.id === m.user_id))
          .filter((u): u is UserRow => !!u && (!filtersDeletedMembers || u.deleted_at === null));
        db.groupMembers.push({ group_id: joinGroupId, user_id: newUser.id });
        for (const member of members) {
          db.friendships.push({
            user_a: Math.min(newUser.id, member.id),
            user_b: Math.max(newUser.id, member.id),
          });
        }
        return [{ id: String(newUser.id), group_exists: true }];
      }

      if (isInviterSignup) {
        const uCte = extractCte(norm, "u");
        const inviterId = Number(values[4]);
        const inviter = db.users.find((u) => u.id === inviterId);
        const uFiltersDeleted = /deleted_at IS NULL/i.test(uCte);
        const inviterActive = !!inviter && (!uFiltersDeleted || inviter.deleted_at === null);
        if (!inviterActive) {
          return /inviter_active/i.test(norm) ? [{ id: null, inviter_active: false }] : [];
        }
        if (db.users.some((u) => u.username.toLowerCase() === username)) {
          return /inviter_active/i.test(norm) ? [{ id: null, inviter_active: true }] : [];
        }
        const newUser: UserRow = {
          id: db.nextUserId++,
          username,
          display_name: String(values[1]),
          password_hash: String(values[2]),
          invite_code: String(values[3]),
          deleted_at: null,
        };
        db.users.push(newUser);
        db.friendships.push({
          user_a: Math.min(inviterId, newUser.id),
          user_b: Math.max(inviterId, newUser.id),
        });
        return /inviter_active/i.test(norm)
          ? [{ id: String(newUser.id), inviter_active: true }]
          : [{ id: String(newUser.id) }];
      }

      if (db.users.some((u) => u.username.toLowerCase() === username)) return [];
      const newUser: UserRow = {
        id: db.nextUserId++,
        username,
        display_name: String(values[1]),
        password_hash: String(values[2]),
        invite_code: String(values[3]),
        deleted_at: null,
      };
      db.users.push(newUser);
      return [{ id: String(newUser.id) }];
    }

    if (/WITH existing_group AS \(/i.test(norm) && /added_member AS \(/i.test(norm)) {
      const groupId = Number(values[0]);
      const userId = Number(values[2]);
      const groupExists = db.groups.some((g) => g.id === groupId);
      if (!groupExists) return [{ group_exists: false, joined: false }];
      const existingMembersCte = extractCte(norm, "existing_members");
      const filtersDeletedMembers = /deleted_at IS NULL/i.test(existingMembersCte);
      const members = db.groupMembers
        .filter((m) => m.group_id === groupId && m.user_id !== userId)
        .map((m) => db.users.find((u) => u.id === m.user_id))
        .filter((u): u is UserRow => !!u && (!filtersDeletedMembers || u.deleted_at === null));
      const alreadyMember = db.groupMembers.some((m) => m.group_id === groupId && m.user_id === userId);
      if (!alreadyMember) {
        db.groupMembers.push({ group_id: groupId, user_id: userId });
        for (const member of members) {
          const a = Math.min(userId, member.id);
          const b = Math.max(userId, member.id);
          if (!db.friendships.some((f) => f.user_a === a && f.user_b === b)) {
            db.friendships.push({ user_a: a, user_b: b });
          }
        }
      }
      return [{ group_exists: true, joined: !alreadyMember }];
    }

    if (/^DELETE FROM sessions WHERE token = \$\d+/i.test(norm)) {
      if (typeof values[0] === "string") deleteSessionToken(values[0]);
      return [];
    }

    if (/^INSERT INTO sessions \(token, user_id, expires_at\)/i.test(norm)) {
      db.sessions.push({ token: String(values[0]), user_id: Number(values[1]) });
      return [];
    }

    if (/^DELETE FROM friend_requests WHERE id = \$\d+ AND (to_id|from_id) =/i.test(norm)) {
      const requestId = Number(values[0]);
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      if (!viewer) return [];
      const isTo = /AND to_id =/i.test(norm);
      const idx = db.friendRequests.findIndex(
        (fr) => fr.id === requestId && (isTo ? fr.to_id === viewer.id : fr.from_id === viewer.id),
      );
      if (idx === -1) return [];
      db.friendRequests.splice(idx, 1);
      return [{ "?column?": 1 }];
    }

    if (/WITH accepted_request AS \(\s*DELETE FROM friend_requests WHERE id = \$\d+ AND to_id =/i.test(norm)) {
      const requestId = Number(values[0]);
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      if (!viewer) return [{ accepted: 0, already_friends: 0, inserted: 0, friend_id: null }];

      const acceptedCte = extractCte(norm, "accepted_request");
      const filtersSenderDeleted = /from_id[\s\S]*deleted_at IS NULL/i.test(acceptedCte);
      const idx = db.friendRequests.findIndex((fr) => {
        if (fr.id !== requestId || fr.to_id !== viewer.id) return false;
        if (!filtersSenderDeleted) return true;
        const sender = db.users.find((u) => u.id === fr.from_id);
        return !!sender && sender.deleted_at === null;
      });
      if (idx === -1) {
        return [{ accepted: 0, already_friends: 0, inserted: 0, friend_id: null }];
      }
      const reqRow = db.friendRequests.splice(idx, 1)[0];
      const a = Math.min(reqRow.from_id, reqRow.to_id);
      const b = Math.max(reqRow.from_id, reqRow.to_id);
      const alreadyFriends = db.friendships.some((f) => f.user_a === a && f.user_b === b);
      let inserted = 0;
      if (!alreadyFriends) {
        db.friendships.push({ user_a: a, user_b: b });
        db.activity.push({ actor_id: viewer.id, type: "friend.added" });
        inserted = 1;
      }
      return [{
        accepted: 1,
        already_friends: alreadyFriends ? 1 : 0,
        inserted,
        friend_id: String(reqRow.from_id),
      }];
    }

    if (/FROM users u WHERE u\.id = \$\d+/i.test(norm) && /last_message_id/i.test(norm)) {
      const friendId = Number(values[values.length - 1]);
      const friend = db.users.find((u) => u.id === friendId);
      return friend
        ? [{ id: String(friend.id), display_name: friend.display_name, username: friend.username, last_message_id: "0", read_message_id: "0" }]
        : [];
    }

    if (/group_balance_rows|(?:FROM settlements WHERE group_id IS NULL|JOIN settlements s ON s\.group_id IS NULL)/i.test(norm)) {
      return [];
    }

    if (/shared_group_ok AS \(/i.test(norm) && /AS friend_name$/i.test(norm)) {
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      const friendId = Number(values.find((v) => typeof v === "number"));
      const rawTarget = db.users.find((u) => u.id === friendId);

      const targetUserCte = extractCte(norm, "target_user");
      const targetUserActive =
        !!rawTarget && (!/deleted_at IS NULL/i.test(targetUserCte) || rawTarget.deleted_at === null);
      const hasTargetGuard = (cteName: string) =>
        /EXISTS\s*\(\s*SELECT 1 FROM target_user\s*\)/i.test(extractCte(norm, cteName));
      const allowedByCte = (cteName: string) =>
        !hasTargetGuard(cteName) || targetUserActive;

      if (!viewer || !rawTarget) {
        return [{
          already_friends: 0,
          accepted: 0,
          requested: 0,
          shared_group_ok: 0,
          current_request: 0,
          current_friendship: 0,
          friend_name: null,
        }];
      }

      const a = Math.min(viewer.id, rawTarget.id);
      const b = Math.max(viewer.id, rawTarget.id);

      const existingFriendship =
        allowedByCte("existing_friendship") &&
        db.friendships.some((f) => f.user_a === a && f.user_b === b);

      let accepted = 0;
      if (allowedByCte("accepted_request") && !existingFriendship) {
        const incomingIdx = db.friendRequests.findIndex(
          (fr) => fr.from_id === rawTarget.id && fr.to_id === viewer.id,
        );
        if (incomingIdx !== -1) {
          db.friendRequests.splice(incomingIdx, 1);
          db.friendships.push({ user_a: a, user_b: b });
          db.activity.push({ actor_id: viewer.id, type: "friend.added" });
          accepted = 1;
        }
      }

      const sharedGroupOk =
        allowedByCte("shared_group_ok") &&
        viewer.id !== rawTarget.id &&
        db.groupMembers.some(
          (m1) => m1.user_id === viewer.id &&
            db.groupMembers.some((m2) => m2.group_id === m1.group_id && m2.user_id === rawTarget.id),
        );

      let requested = 0;
      if (
        allowedByCte("requested") &&
        viewer.id !== rawTarget.id &&
        !existingFriendship &&
        accepted === 0 &&
        sharedGroupOk
      ) {
        const existsReq = db.friendRequests.some(
          (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
        );
        if (!existsReq) {
          db.friendRequests.push({ id: db.nextRequestId++, from_id: viewer.id, to_id: rawTarget.id });
          requested = 1;
        }
      }

      const currentRequest =
        allowedByCte("current_request") &&
        db.friendRequests.some(
          (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
        );
      const currentFriendship =
        allowedByCte("current_friendship") &&
        db.friendships.some((f) => f.user_a === a && f.user_b === b);

      const friendNameExpr = norm.match(/,\s*(\([^)]*\))\s+AS friend_name$/i)?.[1] ?? "";
      const friendNameUsesTargetUser = /FROM target_user\b/i.test(friendNameExpr);
      const friendNameFiltersDeleted = /deleted_at IS NULL/i.test(friendNameExpr);
      const friendName = friendNameUsesTargetUser
        ? (targetUserActive ? rawTarget.display_name : null)
        : (friendNameFiltersDeleted && rawTarget.deleted_at !== null ? null : rawTarget.display_name);

      return [{
        already_friends: existingFriendship ? 1 : 0,
        accepted,
        requested,
        shared_group_ok: sharedGroupOk ? 1 : 0,
        current_request: currentRequest ? 1 : 0,
        current_friendship: currentFriendship ? 1 : 0,
        friend_name: friendName,
      }];
    }

    if (/cleared_rate_limit AS \(/i.test(norm) && /AS friend_id,\s*\(SELECT display_name FROM users WHERE invite_code/i.test(norm)) {
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);

      const idSubquery = norm.match(/\(SELECT id FROM users WHERE invite_code = \$(\d+)([^)]*)\)\s+AS friend_id/i);
      const nameSubquery = norm.match(/\(SELECT display_name FROM users WHERE invite_code = \$(\d+)([^)]*)\)\s+AS friend_name/i);
      const code = idSubquery ? String(values[Number(idSubquery[1]) - 1]) : "";
      const idFiltersDeleted = idSubquery ? /deleted_at IS NULL/i.test(idSubquery[2]) : false;
      const nameFiltersDeleted = nameSubquery ? /deleted_at IS NULL/i.test(nameSubquery[2]) : false;

      const targetById = db.users.find(
        (u) => u.invite_code === code && (!idFiltersDeleted || u.deleted_at === null),
      );
      const targetByName = db.users.find(
        (u) => u.invite_code === code && (!nameFiltersDeleted || u.deleted_at === null),
      );

      for (const cteName of ["existing_friendship", "current_request", "current_friendship"]) {
        const cteBody = extractCte(norm, cteName);
        if (!targetById && !/IS NOT NULL/i.test(cteBody)) {
          throw new Error(`${cteName} omitted friend IS NOT NULL guard before LEAST/GREATEST`);
        }
      }

      if (!viewer || !targetById) {
        return [{
          already_friends: 0,
          accepted: 0,
          requested: 0,
          current_request: 0,
          current_friendship: 0,
          friend_id: null,
          friend_name: targetByName ? targetByName.display_name : null,
        }];
      }

      const a = Math.min(viewer.id, targetById.id);
      const b = Math.max(viewer.id, targetById.id);
      const alreadyFriends = db.friendships.some((f) => f.user_a === a && f.user_b === b);
      let accepted = 0;
      let requested = 0;
      const incomingIdx = db.friendRequests.findIndex(
        (fr) => fr.from_id === targetById.id && fr.to_id === viewer.id,
      );
      if (!alreadyFriends && incomingIdx !== -1) {
        db.friendRequests.splice(incomingIdx, 1);
        db.friendships.push({ user_a: a, user_b: b });
        db.activity.push({ actor_id: viewer.id, type: "friend.added" });
        accepted = 1;
      } else if (!alreadyFriends && viewer.id !== targetById.id) {
        const existsReq = db.friendRequests.some(
          (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
        );
        if (!existsReq) {
          db.friendRequests.push({ id: db.nextRequestId++, from_id: viewer.id, to_id: targetById.id });
          requested = 1;
        }
      }
      const currentRequest = db.friendRequests.some(
        (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
      );
      const currentFriendship = db.friendships.some((f) => f.user_a === a && f.user_b === b);
      return [{
        already_friends: alreadyFriends ? 1 : 0,
        accepted,
        requested,
        current_request: currentRequest ? 1 : 0,
        current_friendship: currentFriendship ? 1 : 0,
        friend_id: String(targetById.id),
        friend_name: targetByName ? targetByName.display_name : null,
      }];
    }

    throw new Error(`Unhandled SQL in auth/deleted-user test harness: ${norm}`);
  }

  const tx = (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment =>
    buildFragment(strings, values);

  const transaction = vi.fn(async (run: ((writer: typeof tx) => SqlFragment[]) | SqlFragment[]) => {
    const queries = typeof run === "function" ? run(tx) : run;
    const out = queries.map((q) => execute(q));
    if (
      afterRecoverReadHook &&
      queries.some((q) => /FROM recovery_codes rc/i.test(q.text))
    ) {
      const hook = afterRecoverReadHook;
      afterRecoverReadHook = null;
      hook();
    }
    return out;
  });

  const sql = Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]): SqlPromise => {
      const frag = buildFragment(strings, values);
      return {
        ...frag,
        then(onfulfilled, onrejected) {
          return Promise.resolve().then(() => execute(frag)).then(onfulfilled, onrejected);
        },
      };
    }),
    { transaction },
  );

  const onAfterRecoverRead = (fn: (() => void) | null) => {
    afterRecoverReadHook = fn;
  };

  return { sql, db, jar, setCalls, onAfterRecoverRead };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => (jar.has(key) ? { value: jar.get(key) } : undefined),
    set: (key: string, value: string) => {
      jar.set(key, value);
      setCalls.push({ name: key, value });
    },
    delete: (key: string) => {
      jar.delete(key);
    },
  }),
}));

const { hashPassword, hashRecoveryCode, verifyPassword } = await import("@/lib/auth");
const { requestOrAcceptFriendshipByCode, requestOrAcceptFriendshipForViewer } = await import("@/lib/relationships");
const recoverRoute = await import("@/app/api/auth/recover/route");
const loginRoute = await import("@/app/api/auth/login/route");
const signupRoute = await import("@/app/api/auth/signup/route");
const friendsRoute = await import("@/app/api/friends/route");
const friendRequestsRoute = await import("@/app/api/friends/requests/route");
const groupsJoinRoute = await import("@/app/api/groups/join/route");

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const ALICE_RECOVERY_CODE = "AB12-CD34-EF56-GH78";
const DELETED_RECOVERY_CODE = "DE12-FA34-BC56-7890";
const BOB_BROWSER_TOKEN = "a".repeat(64);
const BOB_PHONE_TOKEN = "b".repeat(64);
const ALICE_OLD_TOKEN = "c".repeat(64);
const CAROL_TOKEN = "d".repeat(64);

beforeEach(() => {
  jar.clear();
  setCalls.length = 0;
  onAfterRecoverRead(null);
  db.users = [
    {
      id: 10,
      username: "alice",
      display_name: "Alice",
      password_hash: hashPassword("alice-initial-pass"),
      invite_code: "invite_alice_001",
      deleted_at: null,
    },
    {
      id: 20,
      username: "bob",
      display_name: "Bob",
      password_hash: hashPassword("bob-initial-pass"),
      invite_code: "invite_bob_002",
      deleted_at: null,
    },
    {
      id: 30,
      username: "deleted_user",
      display_name: "Deleted User",
      password_hash: hashPassword("deleted-initial-pass"),
      invite_code: "invite_deleted_003",
      deleted_at: "2026-12-01T00:00:00Z",
    },
    {
      id: 40,
      username: "carol",
      display_name: "Carol",
      password_hash: hashPassword("carol-initial-pass"),
      invite_code: "invite_carol_004",
      deleted_at: null,
    },
  ];
  db.recoveryCodes = [
    { id: 1, user_id: 10, code_hash: hashRecoveryCode(ALICE_RECOVERY_CODE), used_at: null },
    { id: 2, user_id: 30, code_hash: hashRecoveryCode(DELETED_RECOVERY_CODE), used_at: null },
  ];
  db.sessions = [
    { token: ALICE_OLD_TOKEN, user_id: 10 },
    { token: BOB_BROWSER_TOKEN, user_id: 20 },
    { token: BOB_PHONE_TOKEN, user_id: 20 },
    { token: CAROL_TOKEN, user_id: 40 },
  ];
  db.groups = [
    { id: 5, name: "Trip", invite_code: "group_invite_trip_005" },
  ];
  db.groupMembers = [
    { group_id: 5, user_id: 10 },
    { group_id: 5, user_id: 20 },
    { group_id: 5, user_id: 30 },
  ];
  db.friendRequests = [];
  db.friendships = [];
  db.activity = [];
  db.lastPriorTokenParam = undefined;
  db.nextUserId = 100;
  db.nextRequestId = 100;
});

describe("POST /api/auth/recover account-switch revocation and concurrency", () => {
  it("revokes the prior browser session on account-switch recovery while keeping other devices", async () => {
    jar.set("sw_session", BOB_BROWSER_TOKEN);

    const invalid = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "alice",
        code: "0000-0000-0000-0000",
        newPassword: "new-password-123",
      }),
    );
    expect(invalid.status).toBe(400);
    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(true);

    const res = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "alice",
        code: ALICE_RECOVERY_CODE,
        newPassword: "new-password-123",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(db.lastPriorTokenParam).toBe(BOB_BROWSER_TOKEN);
    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(false);
    expect(db.sessions.some((s) => s.token === ALICE_OLD_TOKEN)).toBe(false);
    expect(db.sessions.some((s) => s.token === BOB_PHONE_TOKEN)).toBe(true);

    const nextCookie = jar.get("sw_session");
    expect(nextCookie).toMatch(/^[a-f0-9]{64}$/);
    expect(db.sessions.some((s) => s.token === nextCookie && s.user_id === 10)).toBe(true);
    expect(jar.get("sw_cache_owner")).toBe("10");
    expect(verifyPassword("new-password-123", db.users[0].password_hash)).toBe(true);
  });

  it("ignores a malformed sw_session cookie during recovery without deleting unrelated sessions", async () => {
    jar.set("sw_session", "A".repeat(64));
    const res = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "alice",
        code: ALICE_RECOVERY_CODE,
        newPassword: "new-password-456",
      }),
    );
    expect(res.status).toBe(200);
    expect(db.lastPriorTokenParam).toBeNull();
    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(true);
    expect(db.sessions.some((s) => s.token === BOB_PHONE_TOKEN)).toBe(true);
  });

  it("returns 400 without setting a cookie for the losing concurrent recovery request", async () => {
    const [r1, r2] = await Promise.all([
      recoverRoute.POST(
        post("/api/auth/recover", {
          username: "alice",
          code: ALICE_RECOVERY_CODE,
          newPassword: "winner-password-1",
        }),
      ),
      recoverRoute.POST(
        post("/api/auth/recover", {
          username: "alice",
          code: ALICE_RECOVERY_CODE,
          newPassword: "loser-password-2",
        }),
      ),
    ]);

    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    const loser = r1.status === 400 ? r1 : r2;
    expect(await loser.json()).toEqual({ error: "Invalid username or recovery code" });

    const sessionSets = setCalls.filter((c) => c.name === "sw_session");
    expect(sessionSets).toHaveLength(1);
    expect(db.sessions.filter((s) => s.user_id === 10)).toHaveLength(1);
    expect(db.sessions.find((s) => s.user_id === 10)?.token).toBe(sessionSets[0].value);
  });

  it("preserves the caller's existing session when recovery loses a race", async () => {
    jar.set("sw_session", BOB_BROWSER_TOKEN);
    onAfterRecoverRead(() => {
      db.recoveryCodes[0].used_at = "2026-12-25T16:29:59Z";
    });

    const res = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "alice",
        code: ALICE_RECOVERY_CODE,
        newPassword: "loser-password-3",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid username or recovery code" });
    expect(setCalls).toHaveLength(0);
    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(true);
  });
});

describe("deleted-user rejection across login, recover, signup, and relationships", () => {
  it("rejects login for a soft-deleted user without creating a session or setting cookies", async () => {
    const res = await loginRoute.POST(
      post("/api/auth/login", {
        username: "deleted_user",
        password: "deleted-initial-pass",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Incorrect username or password" });
    expect(setCalls).toHaveLength(0);
    expect(db.sessions.some((s) => s.user_id === 30)).toBe(false);
  });

  it("rejects recovery for a soft-deleted user without consuming the code or revoking the caller session", async () => {
    jar.set("sw_session", BOB_BROWSER_TOKEN);
    const res = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "deleted_user",
        code: DELETED_RECOVERY_CODE,
        newPassword: "attempt-password-999",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid username or recovery code" });
    expect(setCalls).toHaveLength(0);
    expect(db.recoveryCodes[1].used_at).toBeNull();
    expect(db.sessions.some((s) => s.user_id === 30)).toBe(false);
    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(true);
  });

  it("rejects a soft-deleted inviter's invite code on signup while keeping username uniqueness unfiltered", async () => {
    const byDeletedInvite = await signupRoute.POST(
      post("/api/auth/signup", {
        username: "fresh_user",
        password: "fresh-password-123",
        displayName: "Fresh User",
        inviteCode: "invite_deleted_003",
      }),
    );
    expect(byDeletedInvite.status).toBe(400);
    expect(await byDeletedInvite.json()).toEqual({ error: "Invalid invite code" });
    expect(db.users.some((u) => u.username === "fresh_user")).toBe(false);
    expect(db.friendships).toHaveLength(0);

    const reuseDeletedUsername = await signupRoute.POST(
      post("/api/auth/signup", {
        username: "deleted_user",
        password: "fresh-password-123",
        displayName: "Reclaimed Name",
      }),
    );
    expect(reuseDeletedUsername.status).toBe(400);
    expect(await reuseDeletedUsername.json()).toEqual({ error: "That username is taken" });
  });

  it("rejects friend requests to a soft-deleted user by userId and by invite code across all relationship states", async () => {
    jar.set("sw_session", ALICE_OLD_TOKEN);

    const bySharedGroup = await friendsRoute.POST(post("/api/friends", { userId: 30 }));
    expect(bySharedGroup.status).toBe(400);
    expect(await bySharedGroup.json()).toEqual({ error: "Use an invite code to add this person" });
    expect(db.friendRequests).toHaveLength(0);
    expect(db.friendships).toHaveLength(0);

    db.friendRequests.push({ id: 50, from_id: 30, to_id: 10 });
    const withIncoming = await requestOrAcceptFriendshipForViewer(ALICE_OLD_TOKEN, 30, true);
    expect(withIncoming).toMatchObject({ status: "shared-group-required", friendName: null });
    expect(db.friendships).toHaveLength(0);
    expect(db.activity).toHaveLength(0);
    expect(db.friendRequests).toHaveLength(1);
    db.friendRequests.length = 0;

    db.friendRequests.push({ id: 51, from_id: 10, to_id: 30 });
    const withOutgoing = await requestOrAcceptFriendshipForViewer(ALICE_OLD_TOKEN, 30, true);
    expect(withOutgoing).toMatchObject({ status: "shared-group-required", friendName: null });
    db.friendRequests.length = 0;

    db.friendships.push({ user_a: 10, user_b: 30 });
    const withExistingFriendship = await requestOrAcceptFriendshipForViewer(ALICE_OLD_TOKEN, 30, true);
    expect(withExistingFriendship).toMatchObject({ status: "shared-group-required", friendName: null });
    db.friendships.length = 0;

    const byCodeHelper = await requestOrAcceptFriendshipByCode(ALICE_OLD_TOKEN, "invite_deleted_003");
    expect(byCodeHelper).toMatchObject({ friendId: null, friendName: null, status: "shared-group-required" });

    const byCodeRoute = await friendsRoute.POST(post("/api/friends", { code: "invite_deleted_003" }));
    expect(byCodeRoute.status).toBe(400);
    expect(await byCodeRoute.json()).toEqual({ error: "No user found for that invite code" });
    expect(db.friendRequests).toHaveLength(0);
    expect(db.friendships).toHaveLength(0);

    const activeByUserId = await friendsRoute.POST(post("/api/friends", { userId: 20 }));
    expect(activeByUserId.status).toBe(200);
    expect(await activeByUserId.json()).toEqual({ status: "requested", id: 20, displayName: "Bob" });
    expect(db.friendRequests).toHaveLength(1);
  });

  it("rejects accepting a friend request from a soft-deleted sender while still allowing decline", async () => {
    jar.set("sw_session", ALICE_OLD_TOKEN);
    db.friendRequests.push({ id: 60, from_id: 30, to_id: 10 });

    const acceptDeleted = await friendRequestsRoute.POST(
      post("/api/friends/requests", { requestId: 60, action: "accept" }),
    );
    expect(acceptDeleted.status).toBe(404);
    expect(await acceptDeleted.json()).toEqual({ error: "Request not found" });
    expect(db.friendships).toHaveLength(0);
    expect(db.activity).toHaveLength(0);
    expect(db.friendRequests.some((fr) => fr.id === 60)).toBe(true);

    const declineDeleted = await friendRequestsRoute.POST(
      post("/api/friends/requests", { requestId: 60, action: "decline" }),
    );
    expect(declineDeleted.status).toBe(200);
    expect(db.friendRequests.some((fr) => fr.id === 60)).toBe(false);

    db.friendRequests.push({ id: 61, from_id: 20, to_id: 10 });
    const acceptActive = await friendRequestsRoute.POST(
      post("/api/friends/requests", { requestId: 61, action: "accept" }),
    );
    expect(acceptActive.status).toBe(200);
    expect(db.friendships).toEqual([{ user_a: 10, user_b: 20 }]);
  });

  it("skips soft-deleted group members when friending on group join and group-invite signup", async () => {
    jar.set("sw_session", CAROL_TOKEN);
    const joinRes = await groupsJoinRoute.POST(
      post("/api/groups/join", { code: "group_invite_trip_005" }),
    );
    expect(joinRes.status).toBe(200);
    expect(db.friendships).toEqual([
      { user_a: 10, user_b: 40 },
      { user_a: 20, user_b: 40 },
    ]);
    expect(db.friendships.some((f) => f.user_a === 30 || f.user_b === 30)).toBe(false);

    jar.clear();
    db.friendships.length = 0;
    const signupRes = await signupRoute.POST(
      post("/api/auth/signup", {
        username: "dave",
        password: "dave-password-123",
        displayName: "Dave",
        inviteCode: "group_invite_trip_005",
      }),
    );
    expect(signupRes.status).toBe(200);
    const dave = db.users.find((u) => u.username === "dave");
    expect(dave).toBeDefined();
    expect(db.friendships.some((f) => f.user_a === 10 && f.user_b === dave!.id)).toBe(true);
    expect(db.friendships.some((f) => f.user_a === 20 && f.user_b === dave!.id)).toBe(true);
    expect(db.friendships.some((f) => f.user_a === 30 || f.user_b === 30)).toBe(false);
  });
});
