import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const transaction = vi.fn();
  const sql = Object.assign(
    vi.fn<(strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>>(),
    { transaction },
  );
  return { sql, transaction, jar };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
    set: (key: string, value: string) => jar.set(key, value),
  }),
}));

const expenseAttachment = await import("@/app/api/attachments/[id]/route");
const aiChatAttachment = await import("@/app/api/groups/[id]/ai-chat/attachments/[attachmentId]/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pdfBytes = Buffer.from("%PDF-1.4\n%%EOF\n", "utf8");

// Guards attachment download routes against Fetch ByteString 500s on non-ASCII filenames
// and private receipt HTTP caching across sign-ins.
describe("attachment download routes", () => {
  beforeEach(() => {
    sql.mockReset();
    transaction.mockReset();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
  });

  it.each([
    {
      label: "macOS U+202F screenshot",
      filename: "Screenshot 2026-12-25 at 8.30.15\u202fAM.png",
      mime: "image/png",
      bytes: pngBytes,
      disposition: "inline; filename=\"Screenshot 2026-12-25 at 8.30.15 AM.png\"; filename*=UTF-8''Screenshot%202026-12-25%20at%208.30.15%E2%80%AFAM.png",
    },
    {
      label: "CJK PDF receipt",
      filename: "領収書.pdf",
      mime: "application/pdf",
      bytes: pdfBytes,
      disposition: "inline; filename=\"receipt.pdf\"; filename*=UTF-8''%E9%A0%98%E5%8F%8E%E6%9B%B8.pdf",
    },
    {
      label: "emoji receipt",
      filename: "🍕 receipt.png",
      mime: "image/png",
      bytes: pngBytes,
      disposition: "inline; filename=\"_ receipt.png\"; filename*=UTF-8''%F0%9F%8D%95%20receipt.png",
    },
    {
      label: "plain ASCII receipt",
      filename: "receipt.png",
      mime: "image/png",
      bytes: pngBytes,
      disposition: "inline; filename=\"receipt.png\"; filename*=UTF-8''receipt.png",
    },
  ])("serves GET /api/attachments/[id] with private no-store and safe disposition for $label", async ({ filename, mime, bytes, disposition }) => {
    transaction.mockResolvedValueOnce([[viewer], [{
      id: "12",
      filename,
      mime,
      data: `\\x${bytes.toString("hex")}`,
      group_id: "3",
      is_member: true,
    }]]);

    const response = await expenseAttachment.GET(
      new NextRequest("http://localhost/api/attachments/12"),
      { params: Promise.resolve({ id: "12" }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(mime);
    expect(response.headers.get("content-disposition")).toBe(disposition);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it.each([
    {
      label: "macOS U+202F screenshot",
      filename: "Screenshot 2026-12-25 at 8.30.15\u202fAM.png",
      disposition: "inline; filename=\"Screenshot 2026-12-25 at 8.30.15 AM.png\"; filename*=UTF-8''Screenshot%202026-12-25%20at%208.30.15%E2%80%AFAM.png",
    },
    {
      label: "CJK receipt",
      filename: "領収書.png",
      disposition: "inline; filename=\"receipt.png\"; filename*=UTF-8''%E9%A0%98%E5%8F%8E%E6%9B%B8.png",
    },
  ])("serves AI chat attachments without ByteString errors for $label", async ({ filename, disposition }) => {
    sql
      .mockResolvedValueOnce([viewer])
      .mockResolvedValueOnce([{
        id: "3",
        name: "Trip",
        currency: "USD",
        ai_expense_chat_enabled: true,
        is_member: true,
        is_active: true,
      }])
      .mockResolvedValueOnce([{
        filename,
        mime: "image/png",
        data: `\\x${pngBytes.toString("hex")}`,
      }]);

    const response = await aiChatAttachment.GET(
      new NextRequest("http://localhost/api/groups/3/ai-chat/attachments/9"),
      { params: Promise.resolve({ id: "3", attachmentId: "9" }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe(disposition);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pngBytes);
  });
});
