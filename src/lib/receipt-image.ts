export const TARGET_RECEIPT_BYTES = 1_400_000;

const SERVER_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const ACCEPTED_MIME = new Set([...SERVER_MIME, "image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]);
const IMAGE_EXT = /\.(?:jpe?g|png|webp|gif|heic|heif)$/i;
const MAX_LONG_EDGES = [2_200, 1_800, 1_440, 1_120];
const QUALITY_STEPS = [0.9, 0.82, 0.74, 0.66];

export interface DecodedReceiptImage {
  image: CanvasImageSource;
  width: number;
  height: number;
  close?: () => void;
}

export interface ReceiptImageDeps {
  decode(file: File): Promise<DecodedReceiptImage>;
  createCanvas(width: number, height: number): HTMLCanvasElement;
  draw(canvas: HTMLCanvasElement, image: DecodedReceiptImage, width: number, height: number): void;
  encode(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null>;
}

function browserDeps(): ReceiptImageDeps {
  return {
    decode: async (file) => {
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(file);
        return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
      }
      const url = URL.createObjectURL(file);
      try {
        const image = new Image();
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new Error("decode"));
          image.src = url;
        });
        return { image, width: image.naturalWidth, height: image.naturalHeight };
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    createCanvas: (width, height) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },
    draw: (canvas, decoded, width, height) => {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas");
      context.fillStyle = "white";
      context.fillRect(0, 0, width, height);
      context.drawImage(decoded.image, 0, 0, width, height);
    },
    encode: (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality)),
  };
}

function scaledSize(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  const scale = longEdge > maxEdge ? maxEdge / longEdge : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function jpegFilename(name: string): string {
  const stem = name.replace(/\.[^./\\]+$/, "");
  return `${stem || "receipt"}.jpg`;
}

export async function prepareReceiptImage(
  file: File,
  deps: ReceiptImageDeps = browserDeps()
): Promise<File> {
  const mimeAllowed = ACCEPTED_MIME.has(file.type) || (!file.type && IMAGE_EXT.test(file.name));
  if (!mimeAllowed) {
    throw new Error("Receipt images must be JPEG, PNG, WebP, GIF, or HEIC.");
  }
  if (file.size <= 0) {
    throw new Error("That receipt image is empty.");
  }
  let decoded: DecodedReceiptImage;
  try {
    decoded = await deps.decode(file);
  } catch {
    throw new Error("That file could not be read as an image.");
  }
  try {
    if (!decoded.width || !decoded.height) {
      throw new Error("That file could not be read as an image.");
    }
    if (SERVER_MIME.has(file.type) && file.size <= TARGET_RECEIPT_BYTES) return file;
    let smallest: Blob | null = null;
    for (const edge of MAX_LONG_EDGES) {
      const size = scaledSize(decoded.width, decoded.height, edge);
      const canvas = deps.createCanvas(size.width, size.height);
      deps.draw(canvas, decoded, size.width, size.height);
      for (const quality of QUALITY_STEPS) {
        const blob = await deps.encode(canvas, "image/jpeg", quality);
        if (!blob) continue;
        if (!smallest || blob.size < smallest.size) smallest = blob;
        if (blob.size <= TARGET_RECEIPT_BYTES) {
          return new File([blob], jpegFilename(file.name), { type: "image/jpeg", lastModified: file.lastModified });
        }
      }
    }
    if (smallest) {
      return new File([smallest], jpegFilename(file.name), { type: "image/jpeg", lastModified: file.lastModified });
    }
    throw new Error("That file could not be read as an image.");
  } finally {
    decoded.close?.();
  }
}
