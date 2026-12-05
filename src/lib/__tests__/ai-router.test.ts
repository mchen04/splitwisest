import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROUTER_MODEL,
  RouterError,
  callRouter,
  extractAssistantText,
  sanitizeRouterMeta,
} from "../ai-router";
import type { RouterMessage } from "../ai-expense-prompt";

const messages: RouterMessage[] = [
  { role: "system", content: "system" },
  {
    role: "user",
    content: [
      { type: "text", text: "split this" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } },
    ],
  },
];

function jsonResponse(content: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

beforeEach(() => {
  vi.stubEnv("MROUTER_PASSWORD", "test-secret");
  vi.stubEnv("MROUTER_URL", "https://router.test");
  vi.stubEnv("MROUTER_TIMEOUT_MS", "1234");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Michael Router client", () => {
  it("always asks for the automatic model with the server credential", async () => {
    const fetchMock = vi.fn(async () => jsonResponse("ok"));
    const result = await callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(result.content).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://router.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-secret");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe(ROUTER_MODEL);
    expect(body.model).toBe("automatic");
    expect(body.messages).toEqual(messages);
    expect((body.messages[1].content as { type: string }[])[1].type).toBe("image_url");
    expect((init.signal as AbortSignal).aborted).toBe(false);
  });

  it("returns only sanitized router headers", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse("ok", 200, {
        "x-router-provider": "  anthropic\n",
        "x-router-model": "claude-opus-5-5",
        "x-router-fallback": "claude:rate_limited,openai:cooldown",
      })
    );
    const result = await callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(result.meta).toEqual({
      provider: "anthropic",
      model: "claude-opus-5-5",
      fallback: "claude:rate_limited,openai:cooldown",
      status: 200,
    });
  });

  it("never pins a provider or model when the router reports a fallback", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse("ok", 200, { "x-router-fallback": "claude:rate_limited", "x-router-model": "other-model" })
    );
    const result = await callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(result.meta.fallback).toBe("claude:rate_limited");
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.model).toBe("automatic");
    expect(JSON.stringify(body)).not.toContain("other-model");
  });

  it("sanitizes control characters and clamps header length", () => {
    const meta = sanitizeRouterMeta(
      {
        "x-router-provider": `bad\u0000value\n${"x".repeat(300)}`,
        "x-router-model": "",
        "x-router-fallback": "maybe",
      },
      200
    );
    expect(meta.provider?.startsWith("badvalue")).toBe(true);
    expect((meta.provider ?? "").length).toBe(120);
    expect(meta.model).toBeNull();
    expect(meta.fallback).toBe("maybe");
  });

  it("fails safely without making a request when the password is missing", async () => {
    vi.stubEnv("MROUTER_PASSWORD", "");
    const fetchMock = vi.fn();
    await expect(callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch }))
      .rejects.toBeInstanceOf(RouterError);
    expect(fetchMock).not.toHaveBeenCalled();
    try {
      await callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch });
    } catch (error) {
      expect((error as RouterError).status).toBe(503);
      expect((error as RouterError).message).toBe("AI chat is temporarily unavailable.");
      expect((error as RouterError).message).not.toContain("MROUTER");
    }
  });

  it("reports a bounded failure for an upstream error without leaking the body", async () => {
    const fetchMock = vi.fn(async () => new Response("secret internal detail", { status: 500 }));
    await expect(callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch }))
      .rejects.toMatchObject({ status: 502, message: expect.stringContaining("nothing was recorded") });
    try {
      await callRouter({ messages, fetchImpl: fetchMock as unknown as typeof fetch });
    } catch (error) {
      expect((error as RouterError).message).not.toContain("secret internal detail");
    }
  });

  it("reports a bounded failure when vision or the network fails", async () => {
    const failedVision = vi.fn(async () => new Response("unsupported image", { status: 400 }));
    await expect(callRouter({ messages, fetchImpl: failedVision as unknown as typeof fetch }))
      .rejects.toMatchObject({ status: 502 });
    const network = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    await expect(callRouter({ messages, fetchImpl: network as unknown as typeof fetch }))
      .rejects.toMatchObject({ status: 503 });
  });

  it("rejects empty or unreadable replies", async () => {
    const empty = vi.fn(async () => jsonResponse("   "));
    await expect(callRouter({ messages, fetchImpl: empty as unknown as typeof fetch }))
      .rejects.toMatchObject({ status: 502 });
    const unreadable = vi.fn(async () => new Response("not json", { status: 200 }));
    await expect(callRouter({ messages, fetchImpl: unreadable as unknown as typeof fetch }))
      .rejects.toMatchObject({ status: 502 });
  });

  it("extracts text from string and multi-part assistant content", () => {
    expect(extractAssistantText({ choices: [{ message: { content: "hello" } }] })).toBe("hello");
    expect(
      extractAssistantText({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] })
    ).toBe("ab");
    expect(extractAssistantText({ choices: [] })).toBe("");
  });
});
