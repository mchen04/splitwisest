import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReceiptAttachment } from "../expense-detail";

function markup(attachment: { id: number; filename: string; mime: string }, focused = false) {
  return renderToStaticMarkup(createElement(ReceiptAttachment, { attachment, focused }));
}

describe("receipt attachment ids", () => {
  it("gives an image receipt its own id under the deep-link target", () => {
    const html = markup({ id: 9, filename: "receipt.png", mime: "image/png" }, true);
    expect(html).toContain('id="expense-receipt-9"');
    expect(html).toContain('id="expense-receipt-image-9"');
    expect(html).not.toContain('id="expense-receipt-link-9"');
    expect(html).toContain("ring-2 ring-accent");
  });

  it("gives a file fallback link its own id under the same deep-link target", () => {
    const html = markup({ id: 9, filename: "receipt.pdf", mime: "application/pdf" });
    expect(html).toContain('id="expense-receipt-9"');
    expect(html).toContain('id="expense-receipt-link-9"');
    expect(html).not.toContain('id="expense-receipt-image-9"');
  });
});
