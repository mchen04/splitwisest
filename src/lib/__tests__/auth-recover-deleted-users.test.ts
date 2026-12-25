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

interface PushSubscriptionRow {
  id: number;
  user_id: number;
  session_token: string;
}

interface NotificationDeliveryRow {
  id: number;
  subscription_id: number;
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

const { sql, db, jar, setCalls, onAfterRecoverRead } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const setCalls: Array<{ name: string; value: string }> = [];
  let afterRecoverReadHook: (() => void) | null = null;

  const db = {
    users: [] as UserRow[],
    recoveryCodes: [] as RecoveryCodeRow[],
    sessions: [] as SessionRow[],
    pushSubscriptions: [] as PushSubscriptionRow[],
    deliveries: [] as NotificationDeliveryRow[],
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
    const removedSubs = new Set(
      db.pushSubscriptions.filter((p) => p.session_token === token).map((p) => p.id),
    );
    db.pushSubscriptions = db.pushSubscriptions.filter((p) => p.session_token !== token);
    db.deliveries = db.deliveries.filter((d) => !removedSubs.has(d.subscription_id));
  }

  function deleteUserSessions(userId: number) {
    const tokens = db.sessions.filter((s) => s.user_id === userId).map((s) => s.token);
    for (const token of tokens) deleteSessionToken(token);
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
      const consumedMatch = norm.match(/consumed AS \(([\s\S]*?)\),\s*reset_user/i);
      const consumedFiltersDeleted = consumedMatch ? /deleted_at IS NULL/i.test(consumedMatch[1]) : false;
      const resetUserMatch = norm.match(/reset_user AS \(([\s\S]*?)\),\s*deleted_sessions/i);
      const resetUserFiltersDeleted = resetUserMatch ? /deleted_at IS NULL/i.test(resetUserMatch[1]) : false;
      const passwordHash = String(values.find((v) => typeof v === "string" && v.startsWith("scrypt:")) ?? "");

      const deletedSessionsMatch = norm.match(/deleted_sessions AS \(([\s\S]*?)\),\s*cleared_rate_limit/i);
      const deletedSessionsSql = deletedSessionsMatch?.[1] ?? "";
      const guardsResetUser = /EXISTS \(SELECT 1 FROM reset_user\)/i.test(deletedSessionsSql);
      const priorTokenMatch = deletedSessionsSql.match(/token = \$(\d+)/i);
      const priorTokenVal = priorTokenMatch ? values[Number(priorTokenMatch[1]) - 1] : undefined;
      db.lastPriorTokenParam = priorTokenVal;

      const createdSessionMatch = norm.match(/created_session AS \(([\s\S]*?RETURNING token\s*)\)/i);
      const newTokenMatch = createdSessionMatch?.[1].match(/SELECT \$(\d+), id/i);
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

      // Mirror real SQL semantics: if deleted_sessions omits EXISTS (SELECT 1 FROM reset_user),
      // an unconditional OR token = $priorToken would revoke the caller's session even on failure.
      if (!guardsResetUser && typeof priorTokenVal === "string") {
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
      return [];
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
      if (/INSERT INTO friendships/i.test(norm)) {
        const inviterId = Number(values[4]);
        db.friendships.push({
          user_a: Math.min(inviterId, newUser.id),
          user_b: Math.max(inviterId, newUser.id),
        });
      }
      return [{ id: String(newUser.id) }];
    }

    if (/^DELETE FROM sessions WHERE token = \$\d+/i.test(norm)) {
      if (typeof values[0] === "string") deleteSessionToken(values[0]);
      return [];
    }

    if (/^INSERT INTO sessions \(token, user_id, expires_at\)/i.test(norm)) {
      db.sessions.push({ token: String(values[0]), user_id: Number(values[1]) });
      return [];
    }

    if (/shared_group_ok AS \(/i.test(norm) && /AS friend_name$/i.test(norm)) {
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      const friendId = Number(values.find((v) => typeof v === "number"));
      if (!viewer) {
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

      const targetCteMatch = norm.match(/target_user AS \(([\s\S]*?)\),\s*existing_friendship/i);
      const filtersTargetDeleted = targetCteMatch ? /deleted_at IS NULL/i.test(targetCteMatch[1]) : false;
      const target = db.users.find(
        (u) => u.id === friendId && (!filtersTargetDeleted || u.deleted_at === null),
      );

      if (!target) {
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

      const a = Math.min(viewer.id, target.id);
      const b = Math.max(viewer.id, target.id);
      const alreadyFriends = db.friendships.some((f) => f.user_a === a && f.user_b === b);
      let accepted = 0;
      let requested = 0;
      const incomingIdx = db.friendRequests.findIndex(
        (fr) => fr.from_id === target.id && fr.to_id === viewer.id,
      );
      const sharedGroup = viewer.id !== target.id && db.groupMembers.some(
        (m1) => m1.user_id === viewer.id &&
          db.groupMembers.some((m2) => m2.group_id === m1.group_id && m2.user_id === target.id),
      );
      if (!alreadyFriends && incomingIdx !== -1) {
        db.friendRequests.splice(incomingIdx, 1);
        db.friendships.push({ user_a: a, user_b: b });
        db.activity.push({ actor_id: viewer.id, type: "friend.added" });
        accepted = 1;
      } else if (!alreadyFriends && sharedGroup) {
        const existsReq = db.friendRequests.some(
          (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
        );
        if (!existsReq) {
          db.friendRequests.push({ id: db.nextRequestId++, from_id: viewer.id, to_id: target.id });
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
        shared_group_ok: sharedGroup ? 1 : 0,
        current_request: currentRequest ? 1 : 0,
        current_friendship: currentFriendship ? 1 : 0,
        friend_name: target.display_name,
      }];
    }

    if (/cleared_rate_limit AS \(/i.test(norm) && /AS friend_id,\s*\(SELECT display_name FROM users WHERE invite_code/i.test(norm)) {
      const viewerToken = values.find((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      const viewer = findUserBySessionToken(viewerToken);
      const codeMatch = norm.match(/\(SELECT id FROM users WHERE invite_code = \$(\d+)([^)]*)\)/i);
      const code = codeMatch ? String(values[Number(codeMatch[1]) - 1]) : "";
      const filtersDeleted = codeMatch ? /deleted_at IS NULL/i.test(codeMatch[2]) : false;

      const target = db.users.find(
        (u) => u.invite_code === code && (!filtersDeleted || u.deleted_at === null),
      );
      if (!viewer || !target) {
        return [{
          already_friends: 0,
          accepted: 0,
          requested: 0,
          current_request: 0,
          current_friendship: 0,
          friend_id: null,
          friend_name: null,
        }];
      }

      const a = Math.min(viewer.id, target.id);
      const b = Math.max(viewer.id, target.id);
      const alreadyFriends = db.friendships.some((f) => f.user_a === a && f.user_b === b);
      let accepted = 0;
      let requested = 0;
      const incomingIdx = db.friendRequests.findIndex(
        (fr) => fr.from_id === target.id && fr.to_id === viewer.id,
      );
      if (!alreadyFriends && incomingIdx !== -1) {
        db.friendRequests.splice(incomingIdx, 1);
        db.friendships.push({ user_a: a, user_b: b });
        db.activity.push({ actor_id: viewer.id, type: "friend.added" });
        accepted = 1;
      } else if (!alreadyFriends && viewer.id !== target.id) {
        const existsReq = db.friendRequests.some(
          (fr) => Math.min(fr.from_id, fr.to_id) === a && Math.max(fr.from_id, fr.to_id) === b,
        );
        if (!existsReq) {
          db.friendRequests.push({ id: db.nextRequestId++, from_id: viewer.id, to_id: target.id });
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
        friend_id: String(target.id),
        friend_name: target.display_name,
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
const recoverRoute = await import("@/app/api/auth/recover/route");
const loginRoute = await import("@/app/api/auth/login/route");
const signupRoute = await import("@/app/api/auth/signup/route");
const friendsRoute = await import("@/app/api/friends/route");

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
  ];
  db.recoveryCodes = [
    { id: 1, user_id: 10, code_hash: hashRecoveryCode(ALICE_RECOVERY_CODE), used_at: null },
    { id: 2, user_id: 30, code_hash: hashRecoveryCode(DELETED_RECOVERY_CODE), used_at: null },
  ];
  db.sessions = [
    { token: ALICE_OLD_TOKEN, user_id: 10 },
    { token: BOB_BROWSER_TOKEN, user_id: 20 },
    { token: BOB_PHONE_TOKEN, user_id: 20 },
  ];
  db.pushSubscriptions = [
    { id: 101, user_id: 10, session_token: ALICE_OLD_TOKEN },
    { id: 201, user_id: 20, session_token: BOB_BROWSER_TOKEN },
    { id: 202, user_id: 20, session_token: BOB_PHONE_TOKEN },
  ];
  db.deliveries = [
    { id: 1001, subscription_id: 201 },
    { id: 1002, subscription_id: 202 },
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
  it("revokes the prior browser session and cascaded push subscription on account-switch recovery while keeping other devices", async () => {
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
    expect(db.pushSubscriptions.some((p) => p.id === 201)).toBe(true);
    expect(db.deliveries.some((d) => d.id === 1001)).toBe(true);

    const res = await recoverRoute.POST(
      post("/api/auth/recover", {
        username: "alice",
        code: ALICE_RECOVERY_CODE,
        newPassword: "new-password-123",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect(db.sessions.some((s) => s.token === BOB_BROWSER_TOKEN)).toBe(false);
    expect(db.pushSubscriptions.some((p) => p.id === 201)).toBe(false);
    expect(db.deliveries.some((d) => d.id === 1001)).toBe(false);

    expect(db.sessions.some((s) => s.token === ALICE_OLD_TOKEN)).toBe(false);
    expect(db.pushSubscriptions.some((p) => p.id === 101)).toBe(false);

    expect(db.sessions.some((s) => s.token === BOB_PHONE_TOKEN)).toBe(true);
    expect(db.pushSubscriptions.some((p) => p.id === 202)).toBe(true);
    expect(db.deliveries.some((d) => d.id === 1002)).toBe(true);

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

  it("preserves the caller's existing session and push subscription when recovery loses a race", async () => {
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
    expect(db.pushSubscriptions.some((p) => p.id === 201)).toBe(true);
    expect(db.deliveries.some((d) => d.id === 1001)).toBe(true);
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

  it("rejects friend requests to a soft-deleted user by userId (shared group or incoming request) and by invite code without DB mutations", async () => {
    jar.set("sw_session", ALICE_OLD_TOKEN);

    const bySharedGroup = await friendsRoute.POST(post("/api/friends", { userId: 30 }));
    expect(bySharedGroup.status).toBe(400);
    expect(await bySharedGroup.json()).toEqual({ error: "Use an invite code to add this person" });
    expect(db.friendRequests).toHaveLength(0);
    expect(db.friendships).toHaveLength(0);

    db.friendRequests.push({ id: 50, from_id: 30, to_id: 10 });
    const withIncoming = await friendsRoute.POST(post("/api/friends", { userId: 30 }));
    expect(withIncoming.status).toBe(400);
    expect(db.friendships).toHaveLength(0);
    expect(db.activity).toHaveLength(0);
    expect(db.friendRequests).toHaveLength(1);
    db.friendRequests.length = 0;

    const byCode = await friendsRoute.POST(post("/api/friends", { code: "invite_deleted_003" }));
    expect(byCode.status).toBe(400);
    expect(await byCode.json()).toEqual({ error: "No user found for that invite code" });
    expect(db.friendRequests).toHaveLength(0);
    expect(db.friendships).toHaveLength(0);

    const activeByUserId = await friendsRoute.POST(post("/api/friends", { userId: 20 }));
    expect(activeByUserId.status).toBe(200);
    expect(await activeByUserId.json()).toEqual({ status: "requested", id: 20, displayName: "Bob" });
    expect(db.friendRequests).toHaveLength(1);
  });
});
