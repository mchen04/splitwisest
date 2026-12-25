import { describe, expect, it } from "vitest";
import { attachmentContentDisposition, safeAttachmentFilename } from "../attachments";

// Guards stored filename sanitization and printable-ASCII + RFC 5987 Content-Disposition formatting.
describe("attachment filenames", () => {
  it("removes header-unsafe characters from stored filenames", () => {
    expect(safeAttachmentFilename("..\r\nbad/path\".png")).toBe("..bad_path.png");
  });

  it("falls back when sanitization leaves no filename", () => {
    expect(safeAttachmentFilename("\r\n\t")).toBe("receipt");
  });

  it("emits an ASCII fallback and RFC 5987 filename* for accented names", () => {
    const header = attachmentContentDisposition("résumé receipt.png");
    expect(header).toBe(
      "inline; filename=\"resume receipt.png\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20receipt.png",
    );
    expect(() => new Response("ok", { headers: { "Content-Disposition": header } })).not.toThrow();
  });

  it("produces Fetch-safe ASCII fallback and UTF-8 filename* for macOS U+202F screenshots", () => {
    const header = attachmentContentDisposition("Screenshot 2026-12-25 at 8.30.15\u202fAM.png");
    expect(header).toBe(
      "inline; filename=\"Screenshot 2026-12-25 at 8.30.15 AM.png\"; filename*=UTF-8''Screenshot%202026-12-25%20at%208.30.15%E2%80%AFAM.png",
    );
    expect(() => new Response("ok", { headers: { "Content-Disposition": header } })).not.toThrow();
  });

  it("preserves safe ASCII extensions when CJK or emoji stems fall back to receipt", () => {
    const cjk = attachmentContentDisposition("領収書.pdf");
    expect(cjk).toBe("inline; filename=\"receipt.pdf\"; filename*=UTF-8''%E9%A0%98%E5%8F%8E%E6%9B%B8.pdf");
    expect(() => new Response("ok", { headers: { "Content-Disposition": cjk } })).not.toThrow();

    const emojiOnly = attachmentContentDisposition("🧾.png");
    expect(emojiOnly).toBe("inline; filename=\"receipt.png\"; filename*=UTF-8''%F0%9F%A7%BE.png");
    expect(() => new Response("ok", { headers: { "Content-Disposition": emojiOnly } })).not.toThrow();

    const noExt = attachmentContentDisposition("領収書");
    expect(noExt).toBe("inline; filename=\"receipt\"; filename*=UTF-8''%E9%A0%98%E5%8F%8E%E6%9B%B8");

    const mixed = attachmentContentDisposition("🍕 receipt.jpg");
    expect(mixed).toBe("inline; filename=\"_ receipt.jpg\"; filename*=UTF-8''%F0%9F%8D%95%20receipt.jpg");
    expect(() => new Response("ok", { headers: { "Content-Disposition": mixed } })).not.toThrow();
  });

  it("percent-encodes RFC 5987 reserved characters ' ( ) * in filename*", () => {
    const header = attachmentContentDisposition("Mom's (lunch) *final*.png");
    expect(header).toBe(
      "inline; filename=\"Mom's (lunch) *final*.png\"; filename*=UTF-8''Mom%27s%20%28lunch%29%20%2Afinal%2A.png",
    );
    expect(() => new Response("ok", { headers: { "Content-Disposition": header } })).not.toThrow();
  });

  it("keeps the quoted filename printable ASCII without quotes or backslashes even for malformed input", () => {
    const inputs = [
      "quote\"and\\slash.png",
      "receipt\u0085line.png",
      "\ud800.png",
      ".png",
      "領収書.日本語",
    ];
    for (const input of inputs) {
      const header = attachmentContentDisposition(input);
      expect(header).toMatch(/^[\x20-\x7e]+$/);
      const quoted = /^inline; filename="([^"\\]+)"; filename\*=UTF-8''[A-Za-z0-9!#$&+\-.^_`|~%]+$/.exec(header);
      expect(quoted).not.toBeNull();
      expect(() => new Response("ok", { headers: { "Content-Disposition": header } })).not.toThrow();
    }
    expect(attachmentContentDisposition("\ud800.png")).toBe(
      "inline; filename=\"receipt.png\"; filename*=UTF-8''%EF%BF%BD.png",
    );
  });
});
