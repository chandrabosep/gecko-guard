import qrcode from "qrcode-generator";
import { describe, expect, it } from "vitest";
import { QR_QUIET_ZONE, qrPath } from "../src/alexa/qr.js";

const LINK = "https://telegram.me/gecko_guard_bot?start=link_739426";

/** Paints the path's rectangles back onto a grid. */
function raster(path: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const [, x, y, run] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(run); i++) grid[Number(y)]![Number(x) + i] = true;
  }
  return grid;
}

describe("qrPath", () => {
  it("draws exactly the dark modules of the QR code, inside a quiet zone", () => {
    const qr = qrcode(0, "M");
    qr.addData(LINK);
    qr.make();
    const count = qr.getModuleCount();

    const { size, path } = qrPath(LINK);
    expect(size).toBe(count + QR_QUIET_ZONE * 2);
    expect(path.replace(/M\d+ \d+h\d+v1h-\d+z/g, "")).toBe("");

    const grid = raster(path, size);
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        const r = row - QR_QUIET_ZONE;
        const c = col - QR_QUIET_ZONE;
        const dark = r >= 0 && c >= 0 && r < count && c < count && qr.isDark(r, c);
        expect(grid[row]![col], `${row},${col}`).toBe(dark);
      }
    }
  });

  it("stays small enough to scan off a small screen", () => {
    expect(qrPath(LINK).size).toBeLessThanOrEqual(41);
  });
});
