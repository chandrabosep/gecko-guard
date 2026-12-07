import qrcode from "qrcode-generator";

/**
 * A QR code as one vector path, for an APL VectorGraphic: the screen draws it
 * itself, so no picture has to be hosted (or fetched) for a code that lives
 * ten minutes.
 */

export interface QrPath {
  /** Side of the square the path is drawn in, in modules, quiet zone included. */
  size: number;
  /** SVG path data: one rectangle per horizontal run of dark modules. */
  path: string;
}

/** Light modules left around the code so a phone camera finds its edge. */
export const QR_QUIET_ZONE = 2;

export function qrPath(text: string): QrPath {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < count; row++) {
    let col = 0;
    while (col < count) {
      if (!qr.isDark(row, col)) {
        col++;
        continue;
      }
      const start = col;
      while (col < count && qr.isDark(row, col)) col++;
      parts.push(`M${start + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h${col - start}v1h-${col - start}z`);
    }
  }
  return { size: count + QR_QUIET_ZONE * 2, path: parts.join("") };
}
