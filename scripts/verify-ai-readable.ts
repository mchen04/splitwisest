import {
  assert,
  assertNoSecretText,
  cleanupQaUsers,
  jsonArray,
  jsonNumber,
  jsonObject,
  jsonString,
  request,
  signup,
} from "./qa-support";
import { randomUUID } from "node:crypto";
import { collectOutcomeRefs, executeTool, type ToolContext } from "../src/lib/ai-tools";
import {
  draftIsAccessible,
  appendMessage,
  finalizeAssistantReply,
  claimUserMessage,
  confirmDraft,
  ensureConversation,
  findClientRequestReply,
  loadDraftForUser,
  saveActiveDraft,
} from "../src/lib/ai-expense-chat";
import { sql } from "../src/lib/db";
import { maybeCompactConversation } from "../src/lib/ai-chat-compaction";
import { enqueueMonthlyReminders } from "../src/lib/monthly-reminders";
import { mergeMessageLinks, namedRecordLinks, sourceRefsAccessible } from "../src/lib/ai-answer-links";
import { extractMoneyMentions } from "../src/lib/ai-answer-check";
import { selectBreakdown } from "../src/lib/ai-evidence";
import { fmtMoney } from "../src/lib/money";

process.env.AI_CHAT_COMPACT_TRIGGER_CHARS ??= "10";
process.env.AI_CHAT_COMPACT_MIN_MESSAGES ??= "2";
process.env.AI_CHAT_RECENT_WINDOW_MESSAGES ??= "1";

const password = randomUUID();
const suffix = `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`;
const today = new Date().toISOString().slice(0, 10);
const future = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==",
  "base64"
);

type GroupInfo = {
  id: number;
  name: string;
  currency: string;
  members: { id: number; displayName: string; username: string }[];
};

type SearchResult = {
  results: Record<string, unknown>[];
  after: string | null;
  hasMore: boolean;
  exhaustive: boolean;
  totalMatches: number;
  covered: number;
};

let failures = 0;

function fail(message: string): never {
  throw new Error(message);
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

function hostGuard(): void {
  const raw = process.env.DATABASE_URL;
  const expected = process.env.EXPECTED_DB_HOST;
  if (!raw || !expected) fail("DATABASE_URL and EXPECTED_DB_HOST are required");
  const host = new URL(raw).hostname;
  if (host !== expected) fail("Refusing to run: DATABASE_URL host does not equal EXPECTED_DB_HOST");
}

async function groupInfo(id: number, cookie: string): Promise<GroupInfo> {
  const { res, json } = await request(`/api/groups/${id}`, { cookie });
  assert(res.status === 200, `group read failed: ${res.status}`);
  const group = jsonObject(json.group, "group");
  const members = jsonArray(json.members, "members").map((member) => {
    const row = jsonObject(member, "member");
    return {
      id: jsonNumber(row.id, "member id"),
      displayName: jsonString(row.displayName, "member displayName"),
      username: jsonString(row.username, "member username"),
    };
  });
  return {
    id: jsonNumber(group.id, "group id"),
    name: jsonString(group.name, "group name"),
    currency: jsonString(group.currency, "group currency"),
    members,
  };
}

function context(viewerId: number, group: GroupInfo, conversationId: number): ToolContext {
  return {
    viewerId,
    groupId: group.id,
    groupName: group.name,
    groupCurrency: group.currency,
    conversationId,
    memberIds: new Set(group.members.map((member) => member.id)),
    memberNames: new Map(group.members.map((member) => [member.id, member.displayName])),
    categoryIds: new Set(),
    timeZone: "UTC",
    recheckAccess: async () => {},
    getTurnSourceRefs: () => [],
  };
}

async function search(ctx: ToolContext, args: Record<string, unknown>): Promise<SearchResult> {
  if (!args.after) ctx.searchState = undefined;
  const outcome = await executeTool(ctx, "search_records", JSON.stringify(args));
  assert(outcome.ok, outcome.error ?? "search failed");
  return outcome.result as SearchResult;
}

function refs(result: SearchResult): string[] {
  return result.results.map((row) => String(row.ref));
}

async function createGroup(cookie: string, name: string): Promise<{ id: number; inviteCode: string }> {
  const { res, json } = await request("/api/groups", { cookie, body: { name, currency: "USD" } });
  assert(res.status === 200, `create group failed: ${res.status}`);
  return { id: jsonNumber(json.id, "group id"), inviteCode: jsonString(json.inviteCode, "invite code") };
}

async function joinGroup(cookie: string, code: string): Promise<void> {
  const { res } = await request("/api/groups/join", { cookie, body: { code } });
  assert(res.status === 200, `join group failed: ${res.status}`);
}

async function befriend(cookie: string, code: string): Promise<void> {
  const add = await request("/api/friends", { cookie, body: { code } });
  assert(add.res.status === 200, `friend request failed: ${add.res.status} ${JSON.stringify(add.json)}`);
}

async function acceptFriend(cookie: string, fromUserId: number): Promise<void> {
  const list = await request("/api/friends", { cookie });
  const incoming = jsonArray(list.json.incomingRequests, "incomingRequests")
    .map((row) => jsonObject(row, "incoming"))
    .find((row) => jsonNumber(row.userId, "userId") === fromUserId);
  assert(incoming, "friend request missing");
  const accept = await request("/api/friends/requests", {
    cookie,
    body: { requestId: jsonNumber(incoming.id, "request id"), action: "accept" },
  });
  assert(accept.res.status === 200, `accept friend failed: ${accept.res.status}`);
}

async function main(): Promise<void> {
  await cleanupQaUsers(suffix);
  process.env.AI_CHAT_COMPACT_MIN_MESSAGES = "2";
  process.env.AI_CHAT_COMPACT_RECENT_WINDOW_MESSAGES = "2";
  process.env.AI_CHAT_COMPACT_TRIGGER_CHARS = "100000";

  const viewer = await signup("reader", suffix, password);
  const member = await signup("member", suffix, password);
  const friend = await signup("dmfriend", suffix, password);
  const stranger = await signup("stranger", suffix, password);
  const leaver = await signup("leaver", suffix, password);

  const group = await createGroup(viewer.cookie, `QA AI Readable ${suffix}`);
  await joinGroup(member.cookie, group.inviteCode);
  const groupView = await groupInfo(group.id, viewer.cookie);
  const viewerCtx = context(viewer.id, groupView, 0);

  await befriend(viewer.cookie, friend.inviteCode);
  await acceptFriend(friend.cookie, viewer.id);
  const outsiderCtx = context(stranger.id, groupView, 0);

  const itemWord = `unicorn${suffix}`;
  const commentWord = `walrus${suffix}`;
  const expense = await request(`/api/groups/${group.id}/expenses`, {
    cookie: viewer.cookie,
    body: {
      title: `QA Brunch ${suffix}`,
      amountCents: 1500,
      currency: "USD",
      date: today,
      payerId: viewer.id,
      categoryId: null,
      notes: "",
      splitMethod: "itemized",
      participants: [{ userId: viewer.id }, { userId: member.id }],
      items: [{ name: itemWord, amountCents: 1500, participantIds: [viewer.id, member.id] }],
    },
  });
  assert(expense.res.status === 200, `create expense failed: ${expense.res.status}`);
  const expenseId = jsonNumber(expense.json.id, "expense id");
  const comment = await request(`/api/expenses/${expenseId}/comments`, {
    cookie: member.cookie,
    body: { body: `Only visible in a comment ${commentWord}` },
  });
  assert(comment.res.status === 200, `create comment failed: ${comment.res.status}`);
  const commentId = jsonNumber(jsonObject(comment.json.comment, "comment").id, "comment id");
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), `receipt-${suffix}.png`);
  const receipt = await request(`/api/expenses/${expenseId}/attachments`, { cookie: viewer.cookie, form });
  assert(receipt.res.status === 200, `create receipt failed: ${receipt.res.status}`);
  const receiptId = jsonNumber(receipt.json.id, "receipt id");

  const groupWord = `narwhal${suffix}`;
  const groupMessage = await request(`/api/groups/${group.id}/messages`, {
    cookie: member.cookie,
    body: { body: `Group secret ${groupWord}` },
  });
  assert(groupMessage.res.status === 200, `create group message failed: ${groupMessage.res.status}`);
  const groupMessageId = jsonNumber(groupMessage.json.id, "group message id");

  const dmWord = `zebra${suffix}`;
  const dm = await request(`/api/dm/${friend.id}/messages`, {
    cookie: viewer.cookie,
    body: { body: `Direct secret ${dmWord}` },
  });
  assert(dm.res.status === 200, `create direct message failed: ${dm.res.status}`);
  const dmId = jsonNumber(dm.json.id, "dm id");

  const recurringWord = `rent${suffix}`;
  const recurring = await request(`/api/groups/${group.id}/recurring`, {
    cookie: viewer.cookie,
    body: {
      title: recurringWord,
      amountCents: 1000,
      currency: "USD",
      payerId: viewer.id,
      categoryId: null,
      participantIds: [viewer.id],
      notes: "",
      cadence: "monthly",
      startDate: future,
    },
  });
  assert(recurring.res.status === 200, `create recurring failed: ${recurring.res.status}`);
  const recurringId = jsonNumber(recurring.json.id, "recurring id");
  const unitWord = `jar${suffix}`;
  const unit = await request(`/api/groups/${group.id}/units`, { cookie: viewer.cookie, body: { name: unitWord } });
  assert(unit.res.status === 200, `create unit failed: ${unit.res.status}`);
  const unitId = jsonNumber(unit.json.id, "unit id");
  const payment = await request(`/api/groups/${group.id}/settlements`, {
    cookie: viewer.cookie,
    body: {
      payerId: member.id,
      recipientId: viewer.id,
      amountCents: 100,
      currency: "USD",
      date: today,
      note: `pay${suffix}`,
    },
  });
  assert(payment.res.status === 200, `create payment failed: ${payment.res.status}`);
  const paymentId = jsonNumber(payment.json.id, "payment id");

  await enqueueMonthlyReminders(new Date("2026-12-01T18:00:00Z"), [viewer.id]);

  await check("expense found by a word only in an item, reporting the item field", async () => {
    const result = await search(viewerCtx, { kind: "expense", query: itemWord });
    assert(result.results.length === 1, "item-only word should find exactly the expense");
    const matched = jsonArray(result.results[0].matched, "matched");
    assert(matched.some((entry) => jsonObject(entry, "match").field === "item"), "matched field must include item");
  });

  await check("expense found by a word only in a comment, reporting the comment field", async () => {
    const result = await search(viewerCtx, { kind: "expense", query: commentWord });
    assert(result.results.length === 1, "comment-only word should find exactly the expense");
    const matched = jsonArray(result.results[0].matched, "matched");
    assert(matched.some((entry) => jsonObject(entry, "match").field === "comment"), "matched field must include comment");
  });

  await check("comment and receipt hits carry their expense context and record hrefs", async () => {
    const comments = await search(viewerCtx, { kind: "comment", query: commentWord });
    assert(refs(comments).includes(`comment:${commentId}`), "comment hit missing");
    assert(String(comments.results[0].href).includes(`expense=${expenseId}`), "comment href must target its expense");
    const receipts = await search(viewerCtx, { kind: "receipt", query: `receipt-${suffix}` });
    assert(refs(receipts).includes(`receipt:${receiptId}`), "receipt hit missing");
    assert(String(receipts.results[0].href).includes(`receipt=${receiptId}`), "receipt href must target its expense");
  });

  await check("group message found by a member and not by a non-member", async () => {
    const inside = await search(viewerCtx, { kind: "message", query: groupWord });
    assert(refs(inside).includes(`message:${groupMessageId}`), "member should find the group message");
    const outside = await search(outsiderCtx, { kind: "message", query: groupWord });
    assert(outside.results.length === 0, "non-member must not find the group message");
  });

  await check("direct message found by both friends and nobody else", async () => {
    const one = await search(viewerCtx, { kind: "message", query: dmWord });
    const other = await search(context(friend.id, groupView, 0), { kind: "message", query: dmWord });
    assert(refs(one).includes(`message:${dmId}`), "sender should find the direct message");
    assert(refs(other).includes(`message:${dmId}`), "recipient should find the direct message");
    const outside = await search(outsiderCtx, { kind: "message", query: dmWord });
    assert(outside.results.length === 0, "a non-participant must not find the direct message");
  });

  await check("answer-named messages, recurring expenses and units link from real tool outcomes", async () => {
    const linkFor = async (args: Record<string, unknown>, answer: string, href: string) => {
      const outcome = await executeTool(viewerCtx, "search_records", JSON.stringify(args));
      assert(outcome.ok, outcome.error ?? "search failed");
      const refs = collectOutcomeRefs(outcome);
      const accessible = new Set(refs.map((ref) => ref.ref));
      const links = mergeMessageLinks([], [], accessible, 12, namedRecordLinks(answer, refs, accessible));
      assert(links.some((link) => link.href === href), `missing link ${href}`);
    };
    await linkFor(
      { kind: "message", query: groupWord, groupId: group.id, limit: 50 },
      `Member said "Group secret ${groupWord}"`,
      `/groups/${group.id}?tab=chat&message=${groupMessageId}`
    );
    await linkFor(
      { kind: "message", query: dmWord, personId: friend.id, limit: 50 },
      `They said "Direct secret ${dmWord}"`,
      `/chat/${friend.id}?message=${dmId}`
    );
    await linkFor(
      { kind: "recurring", query: recurringWord, groupId: group.id, limit: 50 },
      `${recurringWord} is set up every month.`,
      `/groups/${group.id}?recurring=${recurringId}`
    );
    await linkFor(
      { kind: "unit", query: unitWord, groupId: group.id, limit: 50 },
      `The group has a unit called ${unitWord}.`,
      `/groups/${group.id}?tab=balances&unit=${unitId}`
    );
  });

  await check("direct message found by neither participant after unfriending", async () => {
    const removed = await request("/api/friends", { method: "DELETE", cookie: viewer.cookie, body: { friendId: friend.id } });
    assert(removed.res.status === 200, `unfriend failed: ${removed.res.status}`);
    const one = await search(viewerCtx, { kind: "message", query: dmWord });
    const other = await search(context(friend.id, groupView, 0), { kind: "message", query: dmWord });
    assert(one.results.length === 0 && other.results.length === 0, "unfriending must hide the history from both");
  });

  await check("recurring, unit, activity and payment hits respect their rules", async () => {
    const recurringHit = await search(viewerCtx, { kind: "recurring", query: recurringWord });
    assert(refs(recurringHit).includes(`recurring:${recurringId}`), "recurring hit missing");
    const recurringOutside = await search(outsiderCtx, { kind: "recurring", query: recurringWord });
    assert(recurringOutside.results.length === 0, "non-member must not see recurring");
    const unitHit = await search(viewerCtx, { kind: "unit", query: unitWord });
    assert(refs(unitHit).includes(`unit:${unitId}`), "unit hit missing");
    const unitOutside = await search(outsiderCtx, { kind: "unit", query: unitWord });
    assert(unitOutside.results.length === 0, "non-member must not see units");
    const activityHit = await search(viewerCtx, { kind: "activity", query: suffix });
    assert(activityHit.results.length > 0, "member should see group activity");
    const activityOutside = await search(outsiderCtx, { kind: "activity", query: suffix });
    assert(!activityOutside.results.some((r) => r.groupId !== null), `non-member must not see group activity: ${JSON.stringify(activityOutside.results.map((r) => [r.type, r.groupId === null ? "none" : "group"]))}`);
    const paymentHit = await search(viewerCtx, { kind: "payment", query: `pay${suffix}` });
    assert(refs(paymentHit).includes(`payment:${paymentId}`), "group payment hit missing");
  });

  await check("notification hits are limited to the signed-in viewer", async () => {
    const mine = await search(viewerCtx, { kind: "notification", query: "Monthly settle-up" });
    assert(mine.results.length > 0, "viewer should see their own reminder");
    const elsewhere = await search(outsiderCtx, { kind: "notification", query: "Monthly settle-up" });
    assert(elsewhere.results.every((row) => String(row.ref) !== String(mine.results[0].ref)), "another user must not see the notification");
  });

  const pageWord = `pageword${suffix}`;
  for (let index = 0; index < 25; index++) {
    const sent = await request(`/api/groups/${group.id}/messages`, {
      cookie: member.cookie,
      body: { body: `${pageWord} ${index}` },
    });
    assert(sent.res.status === 200, `page message ${index} failed: ${sent.res.status}`);
  }

  await check("paging 25 message matches returns 10/10/5 with no overlap and exhaustive only at the end", async () => {
    const seen: string[] = [];
    const sizes: number[] = [];
    const exhaustive: boolean[] = [];
    let cursor: string | undefined;
    for (;;) {
      const result = await search(viewerCtx, { kind: "message", query: pageWord, limit: 10, after: cursor });
      sizes.push(result.results.length);
      exhaustive.push(result.exhaustive);
      seen.push(...refs(result));
      if (!result.hasMore) break;
      cursor = result.after ?? undefined;
    }
    assert(JSON.stringify(sizes) === JSON.stringify([10, 10, 5]), `page sizes were ${sizes.join("/")}`);
    assert(JSON.stringify(exhaustive) === JSON.stringify([false, false, true]), "exhaustive must be false until the last page");
    assert(new Set(seen).size === 25, "pages overlapped or missed a message");
  });

  const group2 = await createGroup(leaver.cookie, `QA AI Leave ${suffix}`);
  await joinGroup(viewer.cookie, group2.inviteCode);
  const group2Expense = await request(`/api/groups/${group2.id}/expenses`, {
    cookie: leaver.cookie,
    body: {
      title: `QA Leave ${suffix}`,
      amountCents: 100,
      currency: "USD",
      date: today,
      payerId: leaver.id,
      categoryId: null,
      notes: "",
      splitMethod: "equal",
      participants: [{ userId: leaver.id }],
    },
  });
  assert(group2Expense.res.status === 200, `leave-group expense failed: ${group2Expense.res.status}`);
  const group2ExpenseId = jsonNumber(group2Expense.json.id, "group2 expense id");
  const group2Comment = await request(`/api/expenses/${group2ExpenseId}/comments`, {
    cookie: leaver.cookie,
    body: { body: `leave comment ${suffix}` },
  });
  assert(group2Comment.res.status === 200, `group2 comment failed: ${group2Comment.res.status}`);
  const group2CommentId = jsonNumber(jsonObject(group2Comment.json.comment, "comment").id, "group2 comment id");
  const group2Message = await request(`/api/groups/${group2.id}/messages`, {
    cookie: leaver.cookie,
    body: { body: `leave message ${suffix}` },
  });
  assert(group2Message.res.status === 200, `group2 message failed: ${group2Message.res.status}`);
  const group2MessageId = jsonNumber(group2Message.json.id, "group2 message id");

  await check("a stored answer or draft depending on a message or comment becomes inaccessible after access is lost", async () => {
    const refsToCheck = [
      { ref: `message:${group2MessageId}`, groupId: group2.id },
      { ref: `comment:${group2CommentId}`, groupId: group2.id },
    ];
    assert(await sourceRefsAccessible(refsToCheck, viewer.id), "viewer should read the refs while a member");
    assert(await draftIsAccessible({ source_refs: refsToCheck }, viewer.id, group2.id), "draft should be accessible while a member");
    const left = await request(`/api/groups/${group2.id}/members/${viewer.id}`, { method: "DELETE", cookie: viewer.cookie });
    assert(left.res.status === 200, `leave group failed: ${left.res.status}`);
    assert(!(await sourceRefsAccessible(refsToCheck, viewer.id)), "stored answer refs must be inaccessible after leaving");
    assert(!(await draftIsAccessible({ source_refs: refsToCheck }, viewer.id, group2.id)), "draft must be inaccessible after leaving");
  });

  await check("a compaction summary with a lost dependency is not handed to the router", async () => {
    const group3 = await createGroup(stranger.cookie, `QA AI Compact ${suffix}`);
    await joinGroup(viewer.cookie, group3.inviteCode);
    const group3Message = await request(`/api/groups/${group3.id}/messages`, {
      cookie: stranger.cookie,
      body: { body: `compact dependency ${suffix}` },
    });
    assert(group3Message.res.status === 200, `group3 message failed: ${group3Message.res.status}`);
    const group3MessageId = jsonNumber(group3Message.json.id, "group3 message id");
    const conversationId = await ensureConversation(group.id, viewer.id);
    await appendMessage({ conversationId, role: "user", body: `about ${suffix}` });
    await appendMessage({
      conversationId,
      role: "assistant",
      body: "recorded",
      sourceRefs: [{ ref: `message:${group3MessageId}`, groupId: group3.id }],
    });
    await appendMessage({ conversationId, role: "user", body: "second" });
    await appendMessage({ conversationId, role: "assistant", body: "second answer" });
    const userMessageId = await appendMessage({ conversationId, role: "user", body: "third" });
    const first = await maybeCompactConversation({
      conversationId,
      currentUserMessageId: userMessageId,
      viewerId: viewer.id,
      groupId: group.id,
      groupName: groupView.name,
      members: groupView.members,
    });
    assert(first.latest !== null, "summary should be usable while access exists");
    const left = await request(`/api/groups/${group3.id}/members/${viewer.id}`, { method: "DELETE", cookie: viewer.cookie });
    assert(left.res.status === 200, `leave compaction group failed: ${left.res.status}`);
    const after = await maybeCompactConversation({
      conversationId,
      currentUserMessageId: userMessageId,
      viewerId: viewer.id,
      groupId: group.id,
      groupName: groupView.name,
      members: groupView.members,
    });
    assert(after.latest === null, "summary with a lost dependency must not be sent");
  });

  await check("a non-member cannot read a record by ref", async () => {
    const outcome = await executeTool(outsiderCtx, "get_record", JSON.stringify({ ref: `message:${groupMessageId}` }));
    assert(!outcome.ok, "non-member get_record should fail");
  });

  await check("tool output never leaks another user's invite code, password or session", async () => {
    const outcome = await executeTool(viewerCtx, "search_records", JSON.stringify({ query: suffix, limit: 50 }));
    assertNoSecretText(outcome.result, "search result");
  });

  await check("ledger subjects carry the same person, group and currency", async () => {
    const balances = await executeTool(viewerCtx, "get_balances", "{}");
    const records = await executeTool(viewerCtx, "search_records", JSON.stringify({ query: suffix, kind: "expense" }));
    assert(balances.ok && records.ok, "seeded tool outcomes should succeed");
    const debt = (balances.subjects ?? []).find((subject) => subject.kind === "balance" && subject.scope === "group" && subject.direction === "owes_you");
    const record = (records.subjects ?? []).find((subject) => subject.kind === "record");
    assert(debt && record, "seeded balance and expense subjects should exist");
    assert(debt.kind === "balance" && debt.person.id > 0, "a group obligation should name its person");
    assert(record.kind === "record" && record.shares.length > 0, "an expense subject should list every share");
    const answer = `${debt.person.name} owes you ${fmtMoney(debt.amountCents, debt.currency)}. ${record.title} (${fmtMoney(record.amountCents, record.currency)})`;
    const selection = selectBreakdown([...(balances.subjects ?? []), ...(records.subjects ?? [])], answer);
    assert(selection.subjects.length > 0, "the breakdown should select a subject");
  });

  await check("currency parsing and hypothetical scope stay truthful", async () => {
    assert(extractMoneyMentions("CA$12.50")[0]?.currency === "CAD", "CA$ must parse as CAD");
    assert(extractMoneyMentions("¥1,500")[0]?.amountCents === 150000, "¥1,500 must store 150000 cents");
    assert(extractMoneyMentions("₩20,000")[0]?.amountCents === 2000000, "₩20,000 must store 2000000 cents");
    assert(extractMoneyMentions("R$10.00")[0]?.currency === "BRL", "R$ must parse as BRL");
    assert(extractMoneyMentions("MX$5.00")[0]?.currency === "MXN", "MX$ must parse as MXN");
    assert(extractMoneyMentions("CHF 3.00")[0]?.currency === "CHF", "CHF must parse as CHF");
    assert(extractMoneyMentions("12.00 EUR")[0]?.currency === "EUR", "a currency code after an amount must win");
  });

  await check("what_if returns every viewer transfer and excludes an existing readable payment", async () => {
    const ridge = await createGroup(viewer.cookie, `QA Ridge ${suffix}`);
    await joinGroup(member.cookie, ridge.inviteCode);
    await joinGroup(friend.cookie, ridge.inviteCode);
    const base = await request(`/api/groups/${ridge.id}/expenses`, {
      cookie: viewer.cookie,
      body: {
        title: `QA Ridge base ${suffix}`,
        amountCents: 19066,
        currency: "USD",
        date: today,
        payerId: viewer.id,
        categoryId: null,
        notes: "",
        splitMethod: "exact",
        participants: [
          { userId: viewer.id, value: 9533 },
          { userId: member.id, value: 3757 },
          { userId: friend.id, value: 5776 },
        ],
      },
    });
    assert(base.res.status === 200, `ridge expense failed: ${base.res.status}`);
    const payment = await request(`/api/groups/${ridge.id}/settlements`, {
      cookie: viewer.cookie,
      body: {
        payerId: member.id,
        recipientId: viewer.id,
        amountCents: 1000,
        currency: "USD",
        date: today,
        note: `ridge payment ${suffix}`,
      },
    });
    assert(payment.res.status === 200, `ridge payment failed: ${payment.res.status}`);
    const paymentId = jsonNumber(payment.json.id, "ridge payment id");
    const ridgeCtx = context(viewer.id, await groupInfo(ridge.id, viewer.cookie), 0);
    const outcome = await executeTool(ridgeCtx, "what_if", JSON.stringify({ exclude: [`payment:${paymentId}`] }));
    assert(outcome.ok, outcome.error ?? "what_if failed");
    const result = outcome.result as {
      before: { personName: string; amountCents: number; currency: string }[];
      after: { personName: string; amountCents: number; currency: string }[];
    };
    const before = Object.fromEntries(result.before.map((entry) => [entry.personName, entry.amountCents]));
    const after = Object.fromEntries(result.after.map((entry) => [entry.personName, entry.amountCents]));
    assert(before[member.displayName] === 2757 && after[member.displayName] === 3757, `Jon amounts were ${before[member.displayName]} -> ${after[member.displayName]}`);
    assert(before[friend.displayName] === 5776 && after[friend.displayName] === 5776, `Kai amount changed: ${before[friend.displayName]} -> ${after[friend.displayName]}`);
    assert(result.before.length === 2 && result.after.length === 2, "every viewer transfer must be returned");
    assert(collectOutcomeRefs(outcome).some((ref) => ref.href === `/groups/${ridge.id}?tab=balances`), "what_if refs need group links");
  });

  await check("55 matching records page with a short after token and the exact ordered set", async () => {
    const pagingWord = `longpage${suffix}`;
    for (let index = 0; index < 55; index++) {
      const sent = await request(`/api/groups/${group.id}/messages`, {
        cookie: viewer.cookie,
        body: { body: `${pagingWord} ${index}` },
      });
      assert(sent.res.status === 200, `paging message ${index} failed: ${sent.res.status}`);
    }
    const seen: string[] = [];
    const sizes: number[] = [];
    const totals: number[] = [];
    let after: string | undefined;
    for (;;) {
      const result = await search(viewerCtx, { kind: "message", query: pagingWord, limit: 25, after });
      sizes.push(result.results.length);
      totals.push(result.totalMatches);
      seen.push(...refs(result));
      if (!result.hasMore) break;
      after = String(result.after ?? "");
      assert(after.length > 0 && after.length < 60, `continuation token should be short, got ${after.length}`);
    }
    assert(sizes.length >= 3 && sizes.every((size) => size > 0 && size <= 25), `55-row page sizes were ${sizes.join("/")}`);
    assert(seen.length === 55 && new Set(seen).size === 55, "55-row pages lost or duplicated a record");
    assert(totals.every((total) => total === 55), `totalMatches changed across pages: ${totals.join("/")}`);
    assert(seen.every((ref, index) => index === 0 || Number(ref.split(":")[1]) < Number(seen[index - 1].split(":")[1])), "55-row order was not the exact descending set");
  });

  await check("friend requests are visible only to the two parties", async () => {
    const requestee = await signup("requestee", suffix, password);
    await befriend(viewer.cookie, requestee.inviteCode);
    const outgoing = await search(viewerCtx, { kind: "friend_request", query: requestee.displayName, limit: 50 });
    assert(outgoing.results.some((row) => row.direction === "outgoing" && row.username === requestee.username), "sender should see the outgoing request");
    const incoming = await search(context(requestee.id, groupView, 0), { kind: "friend_request", query: viewer.displayName, limit: 50 });
    assert(incoming.results.some((row) => row.direction === "incoming" && row.username === viewer.username), "recipient should see the incoming request");
    const strangerView = await search(outsiderCtx, { kind: "friend_request", query: requestee.displayName, limit: 50 });
    assert(strangerView.results.length === 0, "a third party must not see the request");
    assertNoSecretText(outgoing.results, "friend request result");
  });

  await check("clientRequestId replay creates no second user turn or draft", async () => {
    const conversationId = await ensureConversation(group.id, viewer.id);
    const clientRequestId = randomUUID();
    const first = await claimUserMessage({
      conversationId, body: `replay ${suffix}`, clientRequestId, attemptToken: randomUUID(),
    });
    const second = await claimUserMessage({
      conversationId, body: `replay ${suffix}`, clientRequestId, attemptToken: randomUUID(),
    });
    assert(first.claimed && !second.claimed && first.id === second.id, "second claim must return the stored user message");
    assert(second.requestState === "running", `live claim state was ${second.requestState}`);
    await finalizeAssistantReply({
      conversationId,
      userId: viewer.id,
      userMessageId: first.id,
      attemptToken: first.attemptToken,
      clientRequestId,
      body: "stored reply",
      status: "complete",
    });
    assert(await findClientRequestReply(conversationId, clientRequestId) !== null, "reply must be findable by clientRequestId");
    const rows = await sql`
      SELECT count(*)::int AS n FROM ai_chat_messages
      WHERE conversation_id = ${conversationId} AND role = 'user' AND client_request_id = ${clientRequestId}::uuid`;
    assert(Number(rows[0]?.n ?? 0) === 1, "clientRequestId must store exactly one user turn");
  });

  await check("confirm retry after a source record becomes hidden returns the recorded result without a second expense", async () => {
    await sql`UPDATE groups SET ai_expense_chat_enabled = TRUE WHERE id = ${group.id}`;
    const title = `QA Confirm retry ${suffix}`;
    const source = await request(`/api/groups/${group.id}/expenses`, {
      cookie: viewer.cookie,
      body: {
        title: `QA Source ${suffix}`,
        amountCents: 500,
        currency: "USD",
        date: today,
        payerId: viewer.id,
        categoryId: null,
        notes: "",
        splitMethod: "equal",
        participants: [{ userId: viewer.id }, { userId: member.id }],
      },
    });
    assert(source.res.status === 200, `source expense failed: ${source.res.status}`);
    const sourceId = jsonNumber(source.json.id, "source expense id");
    const conversationId = await ensureConversation(group.id, viewer.id);
    const draft = {
      title,
      amountCents: 1000,
      currency: "USD",
      date: today,
      payerId: viewer.id,
      categoryId: null,
      notes: "",
      splitMethod: "equal" as const,
      participants: [{ userId: viewer.id }, { userId: member.id }],
    };
    const draftId = await saveActiveDraft({
      conversationId,
      groupId: group.id,
      userId: viewer.id,
      draft,
      sourceRefs: [{ ref: `group:${group.id}`, groupId: group.id }, { ref: `expense:${sourceId}`, groupId: group.id }],
    });
    await sql`UPDATE ai_chat_drafts SET state = 'draft', attempt_token = NULL WHERE id = ${draftId}`;
    const stored = await loadDraftForUser(draftId, conversationId, group.id, viewer.id);
    const confirmRequestId = randomUUID();
    await confirmDraft({
      groupId: group.id,
      groupCurrency: "USD",
      user: { id: viewer.id, displayName: viewer.displayName },
      conversationId,
      draftId,
      confirmRequestId,
      revision: stored.revision,
      draft,
    });
    const sourceDetail = await request(`/api/expenses/${sourceId}`, { method: "GET", cookie: viewer.cookie });
    const sourceUpdatedAt = jsonString((sourceDetail.json.expense as Record<string, unknown>).updatedAt, "source updatedAt");
    const removed = await request(`/api/expenses/${sourceId}?expectedUpdatedAt=${encodeURIComponent(sourceUpdatedAt)}`, { method: "DELETE", cookie: viewer.cookie });
    assert(removed.res.status === 200, `source delete failed: ${removed.res.status} ${JSON.stringify(removed.json)}`);
    const retry = await request(`/api/groups/${group.id}/ai-chat/draft/confirm`, {
      cookie: viewer.cookie,
      body: { draftId, confirmRequestId, revision: stored.revision },
    });
    assert(retry.res.status === 200, `confirm retry failed: ${retry.res.status}`);
    assert(retry.json.recorded === true && retry.json.idempotent === true, "retry must report the recorded result");
    const rows = await sql`SELECT count(*)::int AS n FROM expenses WHERE group_id = ${group.id} AND title = ${title}`;
    assert(Number(rows[0]?.n ?? 0) === 1, "confirm retry must not insert a second expense");
  });

  const orbitWord = `orbit${suffix}`;
  const orbitRows = await sql`
    INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate,
      expense_date, payer_id, category_id, notes, split_method, created_by)
    SELECT ${group.id}, 'Orbit note ' || g, 128, 'USD', 128, 1, ${today}::date,
      ${viewer.id}, NULL, ${orbitWord}, 'equal', ${viewer.id}
    FROM generate_series(1, 55) AS g
    RETURNING id`;
  const orbitIds = orbitRows.map((row) => Number(row.id));

  await check("summarize_records returns exact per-currency totals and the chosen measure", async () => {
    const spend = await executeTool(viewerCtx, "summarize_records", JSON.stringify({
      query: orbitWord, kind: "expense", measure: "total_spend",
    }));
    assert(spend.ok, spend.error ?? "summarize failed");
    const result = spend.result as {
      measure: string;
      matchCount: number;
      exhaustive: boolean;
      byCurrency: { currency: string; count: number; total: string; totalCents: number }[];
      sample: unknown[];
    };
    assert(result.measure === "total_spend" && result.matchCount === 55 && result.exhaustive, "55-row measure or count was wrong");
    assert(result.byCurrency.length === 1 && result.byCurrency[0].currency === "USD", "55-row set must be one USD row");
    assert(result.byCurrency[0].count === 55 && result.byCurrency[0].totalCents === 7040 && result.byCurrency[0].total === "$70.40", `55-row total was ${JSON.stringify(result.byCurrency[0])}`);
    assert(result.sample.length === 20, "sample must be capped at 20 refs");
    assert(spend.refs.filter((ref) => ref.ref.startsWith("expense:")).length === 55, "every counted record must be a source ref");
    const share = await executeTool(viewerCtx, "summarize_records", JSON.stringify({
      query: orbitWord, kind: "expense", measure: "your_share",
    }));
    assert(share.ok && (share.result as { measure: string }).measure === "your_share", "measure must be echoed");
  });

  await check("summarize_records returns two currency rows and no converted grand total", async () => {
    const mixedWord = `mixed${suffix}`;
    const mixed = await sql`
      INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate,
        expense_date, payer_id, category_id, notes, split_method, created_by)
      VALUES
        (${group.id}, ${`Mixed USD ${suffix}`}, 2000, 'USD', 2000, 1, ${today}::date, ${viewer.id}, NULL, ${mixedWord}, 'equal', ${viewer.id}),
        (${group.id}, ${`Mixed CAD ${suffix}`}, 500, 'CAD', 500, 1, ${today}::date, ${viewer.id}, NULL, ${mixedWord}, 'equal', ${viewer.id})
      RETURNING id, currency`;
    const usdId = Number(mixed.find((row) => row.currency === "USD")?.id);
    const cadId = Number(mixed.find((row) => row.currency === "CAD")?.id);
    await sql`
      INSERT INTO expense_shares (expense_id, user_id, share_cents)
      VALUES (${usdId}, ${viewer.id}, 1000), (${usdId}, ${member.id}, 1000),
        (${cadId}, ${viewer.id}, 250), (${cadId}, ${member.id}, 250)`;
    const spend = await executeTool(viewerCtx, "summarize_records", JSON.stringify({
      query: mixedWord, kind: "expense", measure: "total_spend",
    }));
    assert(spend.ok, spend.error ?? "mixed summarize failed");
    const result = spend.result as { byCurrency: { currency: string; total: string; totalCents: number }[] } & Record<string, unknown>;
    assert(result.byCurrency.length === 2, "mixed currencies must return two rows");
    assert(result.byCurrency.some((row) => row.currency === "USD" && row.totalCents === 2000 && row.total === "$20.00"), "USD row missing");
    assert(result.byCurrency.some((row) => row.currency === "CAD" && row.totalCents === 500 && row.total === "CA$5.00"), "CAD row missing");
    assert(!("grandTotal" in result) && !("total" in result), "there must be no converted grand total");
    const share = await executeTool(viewerCtx, "summarize_records", JSON.stringify({
      query: mixedWord, kind: "expense", measure: "your_share",
    }));
    const shareResult = share.result as { byCurrency: { currency: string; total: string; totalCents: number }[] };
    assert(shareResult.byCurrency.find((row) => row.currency === "USD")?.totalCents === 1000, "your share must differ from total spend");
  });

  await check("a member who cannot see a group gets totals without its rows, and no match is count zero", async () => {
    const outside = await executeTool(outsiderCtx, "summarize_records", JSON.stringify({
      query: orbitWord, kind: "expense", measure: "total_spend",
    }));
    const outsideResult = outside.result as { matchCount: number; byCurrency: unknown[] };
    assert(outsideResult.matchCount === 0 && outsideResult.byCurrency.length === 0, "non-member must not receive group totals");
    const none = await executeTool(viewerCtx, "summarize_records", JSON.stringify({
      query: `nomatch${suffix}`, kind: "expense", measure: "total_spend",
    }));
    const noneResult = none.result as { matchCount: number; byCurrency: unknown[] };
    assert(noneResult.matchCount === 0 && noneResult.byCurrency.length === 0, "no matches must be count zero with no total");
  });

  await check("message sources page every evidence ref, report sourceCount and re-gate on every call", async () => {
    const conversationId = await ensureConversation(group.id, viewer.id);
    const orbitRefs = orbitIds.map((id) => ({ ref: `expense:${id}`, groupId: group.id }));
    const dependencyRefs = [...orbitRefs, { ref: `group:${group.id}`, groupId: group.id }];
    const userMessageId = await appendMessage({ conversationId, role: "user", body: `sources ${suffix}` });
    const finalized = await finalizeAssistantReply({
      conversationId,
      userId: viewer.id,
      userMessageId,
      attemptToken: null,
      clientRequestId: null,
      body: "Orbit sources",
      status: "complete",
      sourceRefs: dependencyRefs,
      evidenceRefs: orbitRefs,
    });
    assert(finalized.won && finalized.messageId !== null, "sources reply must be stored");
    const messageId = finalized.messageId;
    const first = await request(`/api/groups/${group.id}/ai-chat/messages/${messageId}/sources`, { cookie: viewer.cookie });
    assert(first.res.status === 200, `sources page failed: ${first.res.status}`);
    const firstPage = first.json as { total: number; items: unknown[]; next: string | null };
    assert(firstPage.total === 55 && firstPage.items.length === 50 && firstPage.next !== null, "first sources page must be 50 of 55");
    const second = await request(
      `/api/groups/${group.id}/ai-chat/messages/${messageId}/sources?after=${encodeURIComponent(firstPage.next ?? "")}`,
      { cookie: viewer.cookie }
    );
    assert(second.res.status === 200, `second sources page failed: ${second.res.status}`);
    const secondPage = second.json as { total: number; items: unknown[]; next: string | null };
    assert(secondPage.total === 55 && secondPage.items.length === 5 && secondPage.next === null, "second sources page must be the last 5");
    const payload = await request(`/api/groups/${group.id}/ai-chat`, { cookie: viewer.cookie });
    const stored = jsonArray(payload.json.messages, "messages").find((row) => jsonNumber(jsonObject(row, "message").id, "message id") === messageId);
    assert(stored && jsonNumber(jsonObject(stored, "message").sourceCount, "sourceCount") === 55, "assistant payload sourceCount must be 55");

    const noToolUser = await appendMessage({ conversationId, role: "user", body: "reply with just the word blueberry" });
    const noTool = await finalizeAssistantReply({
      conversationId,
      userId: viewer.id,
      userMessageId: noToolUser,
      attemptToken: null,
      clientRequestId: null,
      body: "blueberry",
      status: "complete",
      sourceRefs: dependencyRefs,
      evidenceRefs: [],
    });
    assert(noTool.won && noTool.messageId !== null, "no-tool reply must be stored");
    const noToolSources = await request(`/api/groups/${group.id}/ai-chat/messages/${noTool.messageId}/sources`, { cookie: viewer.cookie });
    assert(noToolSources.res.status === 200, `no-tool sources failed: ${noToolSources.res.status}`);
    const noToolPage = noToolSources.json as { total: number; items: unknown[]; next: string | null };
    assert(noToolPage.total === 0 && noToolPage.items.length === 0 && noToolPage.next === null, "no-tool reply must have no sources");
    const noToolPayload = await request(`/api/groups/${group.id}/ai-chat`, { cookie: viewer.cookie });
    const noToolStored = jsonArray(noToolPayload.json.messages, "messages").find((row) => jsonNumber(jsonObject(row, "message").id, "message id") === noTool.messageId);
    assert(noToolStored && jsonNumber(jsonObject(noToolStored, "message").sourceCount, "sourceCount") === 0, "no-tool sourceCount must be 0");

    const legacyId = await appendMessage({
      conversationId,
      role: "assistant",
      body: "Legacy sources",
      sourceRefs: orbitRefs,
    });
    const legacyPayload = await request(`/api/groups/${group.id}/ai-chat`, { cookie: viewer.cookie });
    const legacyStored = jsonArray(legacyPayload.json.messages, "messages").find((row) => jsonNumber(jsonObject(row, "message").id, "message id") === legacyId);
    assert(legacyStored && jsonNumber(jsonObject(legacyStored, "message").sourceCount, "sourceCount") === 0, "legacy sourceCount must be 0");
    const legacySources = await request(`/api/groups/${group.id}/ai-chat/messages/${legacyId}/sources`, { cookie: viewer.cookie });
    assert(legacySources.res.status === 200, `legacy sources failed: ${legacySources.res.status}`);
    const legacyPage = legacySources.json as { total: number; items: unknown[] };
    assert(legacyPage.total === 0 && legacyPage.items.length === 0, "legacy message must not fall back to source_refs");

    const strangerGroup = await createGroup(stranger.cookie, `QA Stranger ${suffix}`);
    await sql`UPDATE expenses SET group_id = ${strangerGroup.id} WHERE id = ${orbitIds[0]}`;
    const withheld = await request(`/api/groups/${group.id}/ai-chat/messages/${messageId}/sources`, { cookie: viewer.cookie });
    assert(withheld.res.status === 404, `withheld sources must be 404, got ${withheld.res.status}`);
    await sql`UPDATE expenses SET group_id = ${group.id} WHERE id = ${orbitIds[0]}`;
  });

  await check("an expired claim is taken over and finalizes exactly one reply", async () => {
    const conversationId = await ensureConversation(group.id, viewer.id);
    const clientRequestId = randomUUID();
    const first = await claimUserMessage({
      conversationId, body: `expired ${suffix}`, clientRequestId, attemptToken: randomUUID(),
    });
    assert(first.claimed, "first claim must win");
    await sql`UPDATE ai_chat_messages SET claim_expires_at = now() - interval '1 second' WHERE id = ${first.id}`;
    const second = await claimUserMessage({
      conversationId, body: `expired ${suffix}`, clientRequestId, attemptToken: randomUUID(),
    });
    assert(second.claimed && second.attemptToken !== first.attemptToken, "expired claim must be taken over by a new attempt");
    const loser = await finalizeAssistantReply({
      conversationId, userId: viewer.id, userMessageId: first.id, attemptToken: first.attemptToken,
      clientRequestId, body: "old attempt", status: "error",
    });
    assert(!loser.won && loser.replyId === null, "the expired attempt must not store a reply");
    const winner = await finalizeAssistantReply({
      conversationId, userId: viewer.id, userMessageId: second.id, attemptToken: second.attemptToken,
      clientRequestId, body: "taken over", status: "complete",
    });
    assert(winner.won && winner.messageId !== null, "takeover attempt must store the reply");
    const rows = await sql`
      SELECT count(*)::int AS n FROM ai_chat_messages
      WHERE conversation_id = ${conversationId} AND role = 'assistant' AND client_request_id = ${clientRequestId}::uuid`;
    assert(Number(rows[0]?.n ?? 0) === 1, "an expired claim retried must produce exactly one reply");
  });

  await check("two concurrent finalizes store one reply and leave at most one active draft", async () => {
    const conversationId = await ensureConversation(group.id, viewer.id);
    const clientRequestId = randomUUID();
    const attemptToken = randomUUID();
    const claim = await claimUserMessage({
      conversationId, body: `race ${suffix}`, clientRequestId, attemptToken,
    });
    assert(claim.claimed, "race claim must win");
    const draftId = await saveActiveDraft({
      conversationId,
      groupId: group.id,
      userId: viewer.id,
      draft: {
        title: `Race draft ${suffix}`, amountCents: 500, currency: "USD", date: today,
        payerId: viewer.id, categoryId: null, notes: "", splitMethod: "equal",
        participants: [{ userId: viewer.id }, { userId: member.id }],
      },
      sourceRefs: [{ ref: `group:${group.id}`, groupId: group.id }],
      attemptToken,
    });
    const [a, b] = await Promise.all([
      finalizeAssistantReply({
        conversationId, userId: viewer.id, userMessageId: claim.id, attemptToken, clientRequestId,
        body: "race one", status: "complete", proposalDraftId: draftId,
      }),
      finalizeAssistantReply({
        conversationId, userId: viewer.id, userMessageId: claim.id, attemptToken, clientRequestId,
        body: "race two", status: "complete", proposalDraftId: draftId,
      }),
    ]);
    assert([a.won, b.won].filter(Boolean).length === 1, "exactly one concurrent finalize must win");
    const replies = await sql`
      SELECT count(*)::int AS n FROM ai_chat_messages
      WHERE conversation_id = ${conversationId} AND role = 'assistant' AND client_request_id = ${clientRequestId}::uuid`;
    assert(Number(replies[0]?.n ?? 0) === 1, "two concurrent attempts must store exactly one assistant row");
    const active = await sql`
      SELECT count(*)::int AS n FROM ai_chat_drafts
      WHERE conversation_id = ${conversationId} AND user_id = ${viewer.id} AND state = 'draft'`;
    assert(Number(active[0]?.n ?? 0) <= 1, "at most one active draft may remain");
  });

  await check("a replayed clientRequestId with different content returns 409 and runs nothing", async () => {
    const conversationId = await ensureConversation(group.id, viewer.id);
    const clientRequestId = randomUUID();
    await claimUserMessage({
      conversationId, body: `content one ${suffix}`, clientRequestId, attemptToken: randomUUID(),
    });
    const response = await request(`/api/groups/${group.id}/ai-chat/messages`, {
      cookie: viewer.cookie,
      body: { body: `content two ${suffix}`, clientRequestId },
    });
    assert(response.res.status === 409, `content mismatch must be 409, got ${response.res.status}`);
    assert(response.json.error === "This request was already sent with different content.", "409 message must be exact");
  });

  await cleanupQaUsers(suffix);
  if (failures > 0) {
    console.log(`FAILED ${failures} check(s)`);
    process.exit(1);
  }
  console.log("ALL CHECKS PASSED");
}

try {
  hostGuard();
} catch (error) {
  console.error(`FAIL setup: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(2);
}

main().catch(async (error) => {
  console.error(`FAIL setup: ${error instanceof Error ? error.message : "unknown error"}`);
  try {
    await cleanupQaUsers(suffix);
  } catch {
    console.error("FAIL cleanup");
  }
  process.exit(1);
});
