import { afterEach, describe, expect, it, vi } from "vitest";
import { postChatAttempt } from "../ai-chat/transport";
import { loadSourcesPage } from "../ai-expense-chat";
import type { SendAttempt } from "../ai-chat/send-state";

interface TestFile {
  key: string;
  file: File;
}

function picked(key: string, name: string, contents: string): TestFile {
  return { key, file: new File([contents], name, { type: "image/png" }) };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chat send transport", () => {
  it("posts a new attempt with its visible body, id and attachments", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: "pending", clientRequestId: "request-1" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    const attempt: SendAttempt<TestFile> = {
      clientRequestId: "request-1",
      body: "dinner was $20",
      files: [picked("a", "receipt.png", "abc")],
    };

    await postChatAttempt(7, attempt, "2026-12-06", "UTC");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/groups/7/ai-chat/messages");
    const form = init.body as FormData;
    expect(form.get("body")).toBe("dinner was $20");
    expect(form.get("clientRequestId")).toBe("request-1");
    expect(form.get("today")).toBe("2026-12-06");
    expect(form.get("timeZone")).toBe("UTC");
    const file = form.get("files") as File;
    expect(file.name).toBe("receipt.png");
  });

  it("replays the original snapshot on Retry and posts edited text as a new attempt", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: "pending" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    const original: SendAttempt<TestFile> = {
      clientRequestId: "request-1",
      body: "original text",
      files: [picked("a", "a.png", "a")],
    };
    const retry: SendAttempt<TestFile> = {
      clientRequestId: original.clientRequestId,
      body: original.body,
      files: [...original.files],
    };
    const edited: SendAttempt<TestFile> = {
      clientRequestId: "request-2",
      body: "edited text",
      files: [picked("b", "b.png", "b")],
    };

    await postChatAttempt(7, original, "2026-12-06", "UTC");
    await postChatAttempt(7, retry, "2026-12-06", "UTC");
    await postChatAttempt(7, edited, "2026-12-06", "UTC");

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    const forms = calls.map(([, init]) => init.body as FormData);
    expect(forms[0].get("clientRequestId")).toBe("request-1");
    expect(forms[1].get("clientRequestId")).toBe("request-1");
    expect(forms[1].get("body")).toBe("original text");
    expect((forms[1].get("files") as File).name).toBe("a.png");
    expect(forms[2].get("clientRequestId")).toBe("request-2");
    expect(forms[2].get("body")).toBe("edited text");
    expect((forms[2].get("files") as File).name).toBe("b.png");
  });
});

describe("all sources transport", () => {
  it("requests one page at a time from the contract endpoint", async () => {
    const page = {
      total: 55,
      items: [
        {
          ref: "expense:5",
          kind: "expense",
          label: "Dinner",
          date: "2026-11-20",
          amount: "70.40",
          currency: "USD",
          href: "/groups/1?expense=5",
        },
      ],
      next: "expense:5",
    };
    const fetchMock = vi.fn(async () => jsonResponse(page));
    vi.stubGlobal("fetch", fetchMock);

    const result = await loadSourcesPage(1, 9, "expense:4", "America/Los_Angeles");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/groups/1/ai-chat/messages/9/sources?after=expense%3A4&timeZone=America%2FLos_Angeles",
      expect.objectContaining({ method: "GET" })
    );
    expect(result).toEqual(page);
  });
});
