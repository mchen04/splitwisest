import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE = process.env.EVAL_BASE_URL || "http://localhost:3396";
const PG_URL = process.env.EVAL_PG_URL || "postgres://postgres:postgres@127.0.0.1:55438/splitwisest_money_qa";
const CHROMIUM = process.env.SPLITWISEST_CHROMIUM_PATH || "";

interface TurnMetrics {
  name: string;
  ttfsMs: number | null;
  totalMs: number;
  stages: string[];
  promptChars: number;
  historySent: number;
  compacted: boolean;
  passed: boolean;
  detail: string;
}

function psql(query: string): string {
  return execSync(`psql "${PG_URL}" -tAc ${JSON.stringify(query)}`, { encoding: "utf8" }).trim();
}

async function apiJson(cookie: string | null, urlPath: string, body?: unknown) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method: body ? "POST" : "GET",
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${urlPath} -> ${res.status}: ${JSON.stringify(json)}`);
  return { json, cookie: setCookie ? setCookie.split(";")[0] : cookie };
}

async function sendSseTurn(args: {
  cookie: string;
  groupId: number;
  body: string;
  file?: { name: string; bytes: Buffer; mime: string };
}): Promise<{
  payload: Record<string, unknown>;
  stages: string[];
  ttfsMs: number | null;
  totalMs: number;
}> {
  const form = new FormData();
  form.append("body", args.body);
  form.append("clientRequestId", randomUUID());
  form.append("today", "2026-12-10");
  form.append("timeZone", "America/Los_Angeles");
  if (args.file) {
    form.append("files", new Blob([new Uint8Array(args.file.bytes)], { type: args.file.mime }), args.file.name);
  }
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/groups/${args.groupId}/ai-chat/messages`, {
    method: "POST",
    headers: {
      Cookie: args.cookie,
      Accept: "text/event-stream, application/json",
    },
    body: form,
  });
  if (!res.ok) {
    throw new Error(`POST ai-chat/messages failed: ${res.status} ${await res.text()}`);
  }
  const stages: string[] = [];
  let ttfsMs: number | null = null;
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const payload = await res.json() as Record<string, unknown>;
    return { payload, stages, ttfsMs, totalMs: Date.now() - t0 };
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "message";
  let dataLines: string[] = [];
  let donePayload: Record<string, unknown> | null = null;

  const flush = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    const name = eventName;
    eventName = "message";
    dataLines = [];
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (name === "stage" && typeof parsed.label === "string") {
      if (ttfsMs === null) ttfsMs = Date.now() - t0;
      stages.push(parsed.label);
    } else if (name === "done") {
      donePayload = parsed.payload as Record<string, unknown>;
    } else if (name === "error") {
      throw new Error(`SSE error: ${JSON.stringify(parsed)}`);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") flush();
      else if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      nl = buf.indexOf("\n");
    }
  }
  flush();
  if (!donePayload) throw new Error("SSE stream ended without done event");
  return { payload: donePayload, stages, ttfsMs, totalMs: Date.now() - t0 };
}

async function renderReceiptPng(): Promise<Buffer> {
  const browser = await chromium.launch({
    ...(CHROMIUM ? { executablePath: CHROMIUM } : {}),
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 640 } });
    await page.setContent(`
      <html><body style="font-family: monospace; background: white; color: black; padding: 24px; font-size: 16px;">
        <div style="text-align:center; font-weight:bold; font-size:20px;">DRAGON CITY</div>
        <div style="text-align:center;">824 Main Street, Pleasanton, CA</div>
        <div style="text-align:center;">Date: 2026-12-10  Table 3  4 Guests</div>
        <hr/>
        <pre style="font-family: monospace; font-size: 15px; line-height: 1.5;">
Salt &amp; Pepper Fish           $20.75
Hunan Lamb                   $20.25
Mongolian Beef               $17.95
Pork w/ Garlic Sauce         $16.75
Hot &amp; Sour Soup (Bowl)       $11.75
Steamed Rice (2)              $5.50
Fried Chicken Wings (6)      $10.25
Hot &amp; Sour Soup TO GO        $11.75
-----------------------------------
Subtotal                    $114.95
Tax                          $11.78
Total before tip            $126.73
Tip (18% checked)            $22.81
-----------------------------------
TOTAL                       $149.54
Visa ending 9965
        </pre>
      </body></html>
    `);
    const tmp = path.join("/tmp", `eval-receipt-${Date.now()}.png`);
    await page.screenshot({ path: tmp, fullPage: true });
    const bytes = fs.readFileSync(tmp);
    fs.unlinkSync(tmp);
    return bytes;
  } finally {
    await browser.close();
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const tag = Date.now().toString(36).slice(-5);
  const users: Record<string, { id: number; cookie: string }> = {};
  let groupId: number | null = null;
  const metrics: TurnMetrics[] = [];

  try {
    const receiptPng = await renderReceiptPng();
    const fixturePass = `Eval-${randomUUID()}`;
    for (const [key, displayName, username] of [
      ["mike", "mitchmike", `mitchmike_${tag}`],
      ["jeremy", "jeremy", `jorm_${tag}`],
      ["airplane", "airplane", `plane_${tag}`],
      ["kyle", "Kyle Chen", `kyle_${tag}`],
    ]) {
      const res = await apiJson(null, "/api/auth/signup", {
        username,
        displayName,
        password: fixturePass,
      });
      const uid = Number(psql(`SELECT id FROM users WHERE username = '${username}';`));
      users[key] = { id: uid, cookie: res.cookie! };
    }

    const grp = await apiJson(users.mike.cookie, "/api/groups", { name: "Eaters", currency: "USD" });
    groupId = Number((grp.json.group as { id?: number } | undefined)?.id ?? grp.json.id);
    const inviteCode = psql(`SELECT invite_code FROM groups WHERE id = ${groupId};`);
    for (const key of ["jeremy", "airplane", "kyle"]) {
      await apiJson(users[key].cookie, "/api/groups/join", { code: inviteCode });
    }
    psql(`UPDATE groups SET ai_expense_chat_enabled = true WHERE id = ${groupId};`);

    await apiJson(users.kyle.cookie, `/api/groups/${groupId}/expenses`, {
      title: "Prior Dinner",
      amountCents: 11204,
      currency: "USD",
      date: "2026-12-08",
      payerId: users.kyle.id,
      splitMethod: "equal",
      participants: [{ userId: users.kyle.id }, { userId: users.jeremy.id }],
    });

    const record = (
      name: string,
      res: Awaited<ReturnType<typeof sendSseTurn>>,
      check: (replyBody: string, payload: Record<string, unknown>) => { ok: boolean; detail: string }
    ) => {
      const msgs = (res.payload.messages ?? []) as { role: string; body: string }[];
      const reply = [...msgs].reverse().find((m) => m.role === "assistant")?.body ?? "";
      const comp = (res.payload.compaction ?? {}) as { promptChars?: number; historyMessagesSent?: number; compactedThisTurn?: boolean };
      const outcome = check(reply, res.payload);
      metrics.push({
        name,
        ttfsMs: res.ttfsMs,
        totalMs: res.totalMs,
        stages: res.stages,
        promptChars: comp.promptChars ?? 0,
        historySent: comp.historyMessagesSent ?? 0,
        compacted: Boolean(comp.compactedThisTurn),
        passed: outcome.ok,
        detail: outcome.detail,
      });
    };

    const t1 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "",
      file: { name: "dragon-city.png", bytes: receiptPng, mime: "image/png" },
    });
    record("1_receipt_ocr", t1, (reply) => ({
      ok: reply.includes("149.54") && !reply.includes("You owe Kyle Chen") && t1.stages.includes("Reading receipt…"),
      detail: reply.includes("149.54") ? "OCR ok, no balance leak" : `Unexpected reply: ${reply.slice(0, 120)}`,
    }));

    const t2 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "jet got the chicken wings",
    });
    record("2_ambiguous_name", t2, (reply) => ({
      ok: !reply.includes("You owe Kyle Chen") && /jet/i.test(reply),
      detail: !reply.includes("You owe Kyle Chen") ? "Clarified unknown name cleanly" : `Leaked balance: ${reply.slice(0, 120)}`,
    }));

    const t3 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "airplane got chicken wings, me and mike shared everything else. airplane also shared 1 hot and sour soup with all of us. mike got the hot and sour soup togo. mike should count as 2 ppl and me and airplane count as 1",
    });
    record("3_weighted_split", t3, (reply) => ({
      ok: !reply.includes("You owe Kyle Chen") && reply.length > 20,
      detail: !reply.includes("You owe Kyle Chen") ? "Kept receipt split context" : `Leaked balance: ${reply.slice(0, 120)}`,
    }));

    const t4 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "mike paid",
    });
    const draft = t4.payload.activeDraft as { id?: number; revision?: number; fields?: { amountCents?: number; payerId?: number } } | null;
    record("4_nickname_payer_draft", t4, () => ({
      ok: Boolean(draft?.id) && draft?.fields?.amountCents === 14954 && draft?.fields?.payerId === users.mike.id && t4.stages.includes("Preparing expense preview…"),
      detail: draft?.id ? `Draft #${draft.id} ($149.54, payer=mitchmike)` : "No draft created",
    }));

    if (draft?.id) {
      await apiJson(users.jeremy.cookie, `/api/groups/${groupId}/ai-chat/draft/confirm`, {
        draftId: draft.id,
        revision: String(draft.revision ?? ""),
        confirmRequestId: randomUUID(),
      });
    }

    const t6 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "what do I owe now and why?",
    });
    record("5_ledger_query_after_confirm", t6, (reply) => ({
      ok: reply.includes("Kyle Chen") && reply.includes("56.02") && reply.includes("mitchmike") && t6.stages.includes("Checking balances…"),
      detail: reply.includes("mitchmike") ? "Both balances verified + streamed" : `Missing balance: ${reply.slice(0, 160)}`,
    }));

    const t7 = await sendSseTurn({
      cookie: users.jeremy.cookie,
      groupId,
      body: "hi",
    });
    record("6_casual_greeting", t7, (reply) => ({
      ok: !reply.includes("You owe Kyle Chen") && reply.length > 0,
      detail: !reply.includes("You owe Kyle Chen") ? "Natural reply, no balance dump" : `Leaked balance: ${reply.slice(0, 120)}`,
    }));

    console.log("\n=== Empirical AI Assistant Eval Scorecard ===");
    for (const m of metrics) {
      console.log(
        `${m.passed ? "PASS" : "FAIL"}  ${m.name.padEnd(28)} ttfs=${String(m.ttfsMs ?? "-").padStart(4)}ms  total=${String(m.totalMs).padStart(5)}ms  prompt=${String(m.promptChars).padStart(5)}c  hist=${String(m.historySent).padStart(2)}  stages=[${m.stages.join(" -> ")}]  ${m.detail}`
      );
    }
    const totals = metrics.map((m) => m.totalMs);
    const ttfs = metrics.map((m) => m.ttfsMs ?? 0);
    const passed = metrics.filter((m) => m.passed).length;
    console.log(
      `\nSummary: ${passed}/${metrics.length} passed | TTFS p50=${percentile(ttfs, 50)}ms p95=${percentile(ttfs, 95)}ms | Total p50=${percentile(totals, 50)}ms p95=${percentile(totals, 95)}ms`
    );
    if (passed !== metrics.length) process.exitCode = 1;
  } finally {
    try {
      if (groupId) {
        psql(`DELETE FROM activity WHERE group_id = ${groupId}; DELETE FROM groups WHERE id = ${groupId};`);
      }
      const uids = Object.values(users).map((u) => u.id).filter(Boolean);
      if (uids.length > 0) {
        psql(`DELETE FROM activity WHERE actor_id IN (${uids.join(",")}); DELETE FROM users WHERE id IN (${uids.join(",")});`);
      }
    } catch {
      void 0;
    }
  }
}

void main();
