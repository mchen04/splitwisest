const FALLBACK_FILENAME = "receipt";
const SAFE_ASCII_EXT = /(\.[A-Za-z0-9]{1,10})$/;

export function safeAttachmentFilename(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  const filename = raw
    .replace(/[/\\]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/"/g, "")
    .trim();
  return filename || FALLBACK_FILENAME;
}

function asciiFallbackFilename(safe: string): string {
  const extMatch = SAFE_ASCII_EXT.exec(safe);
  const ext = extMatch ? extMatch[1] : "";
  const rawStem = ext ? safe.slice(0, -ext.length) : safe;
  // Fetch Headers require ByteStrings, so keep the quoted fallback printable ASCII
  // (0x20-0x7E without quotes or backslashes) while preserving any safe ASCII extension.
  const stem = rawStem
    .toWellFormed()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\p{Zs}/gu, " ")
    .replace(/[^\x20-\x7e]|["\\]/gu, "_")
    .trim();
  const base = /[A-Za-z0-9]/.test(stem) ? stem : FALLBACK_FILENAME;
  return `${base}${ext}`;
}

function encodeRfc5987(value: string): string {
  // RFC 5987 attr-char forbids ' ( ) *, which encodeURIComponent leaves unencoded.
  return encodeURIComponent(value.toWellFormed()).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function attachmentContentDisposition(filename: unknown): string {
  const safe = safeAttachmentFilename(filename);
  const fallback = asciiFallbackFilename(safe);
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

// Verify the upload's leading "magic" bytes actually match its declared MIME, so
// a script payload labeled image/png can't be stored and later served inline.
export function attachmentBytesMatchMime(buf: Buffer, mime: string): boolean {
  const startsWith = (...bytes: number[]) => bytes.every((b, i) => buf[i] === b);
  const ascii = (start: number, end: number) => buf.subarray(start, end).toString("latin1");
  switch (mime) {
    case "image/jpeg":
      return startsWith(0xff, 0xd8, 0xff);
    case "image/png":
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/gif":
      return ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a";
    case "image/webp":
      return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
    case "application/pdf":
      // Require the %PDF- signature at the very start. A 1KB search window let an
      // HTML/JS-then-%PDF- polyglot pass; magic bytes are by definition at offset 0.
      return ascii(0, 5) === "%PDF-";
    default:
      return false;
  }
}
