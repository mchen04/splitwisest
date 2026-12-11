import { describe, expect, it, vi } from "vitest";
import {
  prepareReceiptImage,
  TARGET_RECEIPT_BYTES,
  type ReceiptImageDeps,
} from "../receipt-image";

function fileOf(name: string, type: string, size: number): File {
  return new File([new Uint8Array(size)], name, { type });
}

function fakeDeps(overrides: Partial<ReceiptImageDeps> = {}): ReceiptImageDeps {
  return {
    decode: vi.fn(async () => ({ image: {} as CanvasImageSource, width: 3000, height: 4000 })),
    createCanvas: vi.fn((width: number, height: number) => ({ width, height } as HTMLCanvasElement)),
    draw: vi.fn(),
    encode: vi.fn(async () => new Blob([new Uint8Array(1_000_000)], { type: "image/jpeg" })),
    ...overrides,
  };
}

describe("prepareReceiptImage", () => {
  it("resizes and re-encodes a large image under the target budget as JPEG", async () => {
    const sizes = [2_400_000, 2_000_000, 1_700_000, 1_600_000, 1_200_000];
    let call = 0;
    const deps = fakeDeps({
      encode: vi.fn(async () => new Blob([new Uint8Array(sizes[call++])], { type: "image/jpeg" })),
    });
    const prepared = await prepareReceiptImage(fileOf("receipt.png", "image/png", 3_268_414), deps);
    expect(prepared.type).toBe("image/jpeg");
    expect(prepared.name).toBe("receipt.jpg");
    expect(prepared.size).toBeLessThanOrEqual(TARGET_RECEIPT_BYTES);
    expect(deps.createCanvas).toHaveBeenNthCalledWith(1, 1650, 2200);
    expect(deps.createCanvas).toHaveBeenNthCalledWith(2, 1350, 1800);
    expect(deps.draw).toHaveBeenCalled();
  });

  it("passes a normal image through untouched", async () => {
    const original = fileOf("small.png", "image/png", 1_000_000);
    const deps = fakeDeps({
      decode: vi.fn(async () => ({ image: {} as CanvasImageSource, width: 1200, height: 1600 })),
    });
    const prepared = await prepareReceiptImage(original, deps);
    expect(prepared).toBe(original);
    expect(deps.decode).toHaveBeenCalledTimes(1);
    expect(deps.createCanvas).not.toHaveBeenCalled();
    expect(deps.encode).not.toHaveBeenCalled();
  });

  it("rejects unsupported MIME types without decoding", async () => {
    const deps = fakeDeps();
    await expect(prepareReceiptImage(fileOf("notes.txt", "text/plain", 10), deps)).rejects.toThrow(
      "Receipt images must be JPEG, PNG, WebP, GIF, or HEIC."
    );
    expect(deps.decode).not.toHaveBeenCalled();
  });

  it("transcodes a HEIC image to JPEG even when under target bytes", async () => {
    const deps = fakeDeps({
      encode: vi.fn(async () => new Blob([new Uint8Array(40_000)], { type: "image/jpeg" })),
    });
    const out = await prepareReceiptImage(fileOf("IMG_1234.HEIC", "image/heic", 500_000), deps);
    expect(out.type).toBe("image/jpeg");
    expect(out.name).toBe("IMG_1234.jpg");
    expect(deps.decode).toHaveBeenCalledTimes(1);
    expect(deps.encode).toHaveBeenCalled();
  });

  it("rejects empty files", async () => {
    const deps = fakeDeps();
    await expect(prepareReceiptImage(fileOf("empty.png", "image/png", 0), deps)).rejects.toThrow(
      "That receipt image is empty."
    );
    expect(deps.decode).not.toHaveBeenCalled();
  });

  it("rejects corrupt images that cannot be decoded", async () => {
    const deps = fakeDeps({
      decode: vi.fn(async () => {
        throw new Error("broken");
      }),
    });
    await expect(prepareReceiptImage(fileOf("broken.png", "image/png", 2_000_000), deps)).rejects.toThrow(
      "That file could not be read as an image."
    );
  });

  it("rejects decoded images with no dimensions", async () => {
    const deps = fakeDeps({
      decode: vi.fn(async () => ({ image: {} as CanvasImageSource, width: 0, height: 0 })),
    });
    await expect(prepareReceiptImage(fileOf("blank.png", "image/png", 2_000_000), deps)).rejects.toThrow(
      "That file could not be read as an image."
    );
  });
});
