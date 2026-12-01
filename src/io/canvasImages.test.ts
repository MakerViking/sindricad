// What a canvas image IS is decided by its bytes, never by its name, and the
// size cap is enforced before anything is kept. Same table as container.rs
// sniff_image, which has its own tests on the Rust side.
import { describe, expect, it } from "vitest";
import {
  CanvasImageError, MAX_CANVAS_IMAGE_BYTES, canvasImageMessage, checkImageBytes, forgetFailedCanvasImages, loadCanvasImage,
  setCanvasImageStore, sniffImage,
} from "./canvasImages";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
const JPG = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10];
const WEBP = [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50];

describe("sniffImage", () => {
  it("knows PNG, JPEG and WebP by their magic numbers", () => {
    expect(sniffImage(new Uint8Array(PNG))).toBe("png");
    expect(sniffImage(new Uint8Array(JPG))).toBe("jpg");
    expect(sniffImage(new Uint8Array(WEBP))).toBe("webp");
  });

  it("refuses everything else, including a truncated header and look-alikes", () => {
    expect(sniffImage(new Uint8Array([]))).toBeNull();
    expect(sniffImage(new Uint8Array(PNG.slice(0, 7)))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("GIF89a........"))).toBeNull();
    // RIFF but not WEBP (a WAV file)
    expect(sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull();
  });
});

describe("checkImageBytes", () => {
  it("returns the real format, whatever the file was called", () => {
    expect(checkImageBytes(new Uint8Array(JPG))).toBe("jpg");
  });

  it("refuses over the cap with a message that names the cap", () => {
    const big = new Uint8Array(MAX_CANVAS_IMAGE_BYTES + 1);
    big.set(PNG);
    let err: unknown;
    try {
      checkImageBytes(big);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CanvasImageError);
    expect((err as CanvasImageError).code).toBe("too_large");
    expect(canvasImageMessage(err)).toContain("25");
  });

  it("refuses bytes that are not an image", () => {
    expect(() => checkImageBytes(new TextEncoder().encode("hello"))).toThrow(CanvasImageError);
  });

  it("tells a damaged image in the file apart from one that is not there, and names the open dialog", () => {
    expect(canvasImageMessage("damaged")).toMatch(/in this file is damaged/);
    expect(canvasImageMessage("damaged")).not.toBe(canvasImageMessage("missing"));
    expect(canvasImageMessage(new CanvasImageError("busy"))).toMatch(/already open/);
  });

  it("turns Rust's error codes into sentences, and anything unknown into 'could not be read'", () => {
    expect(canvasImageMessage("not_image")).toMatch(/PNG, JPEG or WebP/);
    expect(canvasImageMessage(new Error("EACCES: permission denied"))).toBe(canvasImageMessage("unreadable"));
  });
});

describe("a failed image load", () => {
  it("is forgotten AT ONCE, so the redraw right after an Open reads the store afresh", async () => {
    let reads = 0;
    setCanvasImageStore({
      pick: async () => null,
      read: async () => {
        reads++;
        throw new CanvasImageError("missing");
      },
    });
    const h = "d".repeat(64);
    await expect(loadCanvasImage(h, "png")).rejects.toBeInstanceOf(CanvasImageError);
    await Promise.resolve(); // let the failure be recorded
    void loadCanvasImage(h, "png").catch(() => {});
    expect(reads, "a failure is cached until forgotten").toBe(1);
    forgetFailedCanvasImages();
    // no await between: this is what load()'s redraw does right after the Open
    void loadCanvasImage(h, "png").catch(() => {});
    expect(reads).toBe(2);
    setCanvasImageStore(null);
  });
});
