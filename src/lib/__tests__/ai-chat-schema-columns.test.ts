import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const migrate = readFileSync(path.join(root, "scripts/migrate.ts"), "utf8");
const migration = readFileSync(path.join(root, "scripts/migrations/20261206_ai_chat_source_refs.sql"), "utf8");
const sources = [
  readFileSync(path.join(root, "src/lib/ai-expense-chat.ts"), "utf8"),
  readFileSync(path.join(root, "src/app/api/groups/[id]/ai-chat/messages/route.ts"), "utf8"),
];

function schemaColumns(): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const create = /CREATE TABLE IF NOT EXISTS (ai_chat_\w+) \(([\s\S]*?)\n  \)/g;
  for (const match of migrate.matchAll(create)) {
    const columns = new Set<string>();
    for (const line of match[2].split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || /^(UNIQUE|PRIMARY|FOREIGN|CHECK|CONSTRAINT)\b/.test(trimmed)) continue;
      const column = /^([a-z_][a-z0-9_]*)\s/.exec(trimmed);
      if (column) columns.add(column[1]);
    }
    tables.set(match[1], columns);
  }
  const alter = /ALTER TABLE (ai_chat_\w+) ADD COLUMN IF NOT EXISTS ([a-z_][a-z0-9_]*)/g;
  for (const text of [migrate, migration]) {
    for (const match of text.matchAll(alter)) {
      const columns = tables.get(match[1]) ?? new Set<string>();
      columns.add(match[2]);
      tables.set(match[1], columns);
    }
  }
  return tables;
}

function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of value) {
    if (character === "(") depth++;
    if (character === ")") depth--;
    if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function columnName(item: string): string | null {
  const simple = /^(?:[a-z_]\w*\.)?([a-z_]\w*)$/.exec(item.trim());
  return simple ? simple[1] : null;
}

function topLevelSelectLists(sql: string, table: string): string[] {
  const lists: string[] = [];
  let depth = 0;
  let selectAt = -1;
  for (let index = 0; index < sql.length; index++) {
    const character = sql[index];
    if (character === "(") depth++;
    else if (character === ")") depth--;
    if (depth !== 0) continue;
    if (/^SELECT\b/i.test(sql.slice(index, index + 6)) && (index === 0 || !/[a-z0-9_]/i.test(sql[index - 1]))) {
      selectAt = index + 6;
      continue;
    }
    if (/^FROM\b/i.test(sql.slice(index, index + 4)) && (index === 0 || !/[a-z0-9_]/i.test(sql[index - 1]))) {
      const rest = sql.slice(index + 4);
      const tableMatch = /^\s+([a-z_]\w*)/i.exec(rest);
      if (tableMatch && tableMatch[1].toLowerCase() === table.toLowerCase() && selectAt >= 0) {
        lists.push(sql.slice(selectAt, index));
      }
      selectAt = -1;
    }
  }
  return lists;
}

function referencedColumns(sql: string, table: string): string[] {
  const names: string[] = [];
  const insert = new RegExp(`INSERT INTO ${table}\\s*\\(([^)]*)\\)`, "gi");
  for (const match of sql.matchAll(insert)) {
    for (const item of splitTopLevel(match[1])) {
      const name = columnName(item);
      if (name) names.push(name);
    }
  }
  for (const list of topLevelSelectLists(sql, table)) {
    for (const item of splitTopLevel(list)) {
      const withoutAlias = item.replace(/\s+AS\s+[a-z_]\w*$/i, "");
      const name = columnName(withoutAlias);
      if (name) names.push(name);
    }
  }
  const update = new RegExp(`UPDATE\\s+${table}\\s+SET\\s+([\\s\\S]*?)(?:WHERE|RETURNING|$)`, "gi");
  for (const match of sql.matchAll(update)) {
    for (const assignment of splitTopLevel(match[1])) {
      const name = columnName(assignment.split("=")[0] ?? "");
      if (name) names.push(name);
    }
  }
  if (sql.includes(table) && /RETURNING/i.test(sql)) {
    const returned = sql.split(/RETURNING/i).slice(1).join("RETURNING");
    for (const item of splitTopLevel(returned)) {
      const withoutAlias = item.replace(/\s+AS\s+[a-z_]\w*$/i, "");
      const name = columnName(withoutAlias);
      if (name) names.push(name);
    }
  }
  return names;
}

describe("ai chat SQL columns", () => {
  it("only names ai_chat_* columns that exist in the schema", () => {
    const tables = schemaColumns();
    const missing: string[] = [];
    for (const source of sources) {
      for (const match of source.matchAll(/sql`([\s\S]*?)`/g)) {
        const sql = match[1];
        for (const [table, columns] of tables.entries()) {
          if (!sql.includes(table)) continue;
          for (const name of referencedColumns(sql, table)) {
            if (!columns.has(name)) missing.push(`${table}.${name} (${sql.slice(0, 90).replace(/\s+/g, " ")})`);
          }
        }
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it("allows the mismatch status in the ai_chat_messages constraint", () => {
    expect(migrate).toContain("CHECK (status IN ('complete', 'error', 'mismatch'))");
    expect(migration).toContain("CHECK (status IN ('complete', 'error', 'mismatch'))");
  });

  it("only re-adds the status check when the current constraint does not allow mismatch", () => {
    for (const source of [migrate, migration]) {
      expect(source).toContain("pg_get_constraintdef(c.oid) LIKE '%mismatch%'");
      expect(source).toContain("ALTER TABLE ai_chat_messages DROP CONSTRAINT IF EXISTS ai_chat_messages_status_check");
      const dropAt = source.indexOf("ALTER TABLE ai_chat_messages DROP CONSTRAINT IF EXISTS ai_chat_messages_status_check");
      const guardAt = source.indexOf("IF NOT EXISTS (");
      expect(guardAt).toBeGreaterThan(-1);
      expect(guardAt).toBeLessThan(dropAt);
    }
  });

  it("declares the client request column and unique partial index in both migration files", () => {
    for (const source of [migrate, migration]) {
      expect(source).toContain("client_request_id UUID");
      expect(source).toContain("ai_chat_messages_client_request_idx");
      expect(source).toContain("WHERE role = 'user' AND client_request_id IS NOT NULL");
    }
  });

  it("declares claim, attempt and receipt columns plus the unique assistant reply index in both files", () => {
    for (const source of [migrate, migration]) {
      expect(source).toContain("ADD COLUMN IF NOT EXISTS attempt_token UUID");
      expect(source).toContain("ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ");
      expect(source).toContain("ADD COLUMN IF NOT EXISTS receipt_message_id BIGINT");
      expect(source).toContain("ai_chat_messages_attempt_reply_idx");
      expect(source).toContain("WHERE role = 'assistant' AND client_request_id IS NOT NULL");
      expect(source).toContain("CHECK (state IN ('draft', 'staged', 'confirmed', 'cancelled', 'replaced'))");
    }
  });
});

function objectCallBodies(source: string, name: string): string[] {
  const bodies: string[] = [];
  const needle = `${name}(`;
  let index = source.indexOf(needle);
  while (index >= 0) {
    let depth = 0;
    let end = index + needle.length - 1;
    for (let cursor = index + needle.length - 1; cursor < source.length; cursor++) {
      if (source[cursor] === "(") depth++;
      if (source[cursor] === ")") {
        depth--;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    bodies.push(source.slice(index + needle.length, end));
    index = source.indexOf(needle, index + needle.length);
  }
  return bodies;
}

describe("AI chat JSON object SQL", () => {
  it("casts every interpolated parameter inside jsonb_build_object", () => {
    const source = readFileSync(path.join(root, "src/lib/ai-expense-chat.ts"), "utf8");
    const missing: string[] = [];
    for (const body of objectCallBodies(source, "jsonb_build_object")) {
      for (const match of body.matchAll(/\$\{[^}]+\}/g)) {
        const after = body.slice((match.index ?? 0) + match[0].length).trimStart();
        if (!after.startsWith("::")) missing.push(match[0]);
      }
    }
    expect(missing).toEqual([]);
  });
});
