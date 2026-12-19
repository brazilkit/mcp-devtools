import { deflateSync } from 'node:zlib';

/**
 * Draws a small "web page" thumbnail and returns it as a base64 PNG, so the
 * demo's screenshot tool returns something that looks like a screenshot.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

type Rgb = [number, number, number];

export function demoScreenshotBase64(width = 240, height = 150): string {
  const white: Rgb = [255, 255, 255];
  const pixels = new Uint8Array(width * height * 3);
  const fill = (x: number, y: number, w: number, h: number, [r, g, b]: Rgb): void => {
    for (let yy = Math.max(0, y); yy < Math.min(height, y + h); yy++) {
      for (let xx = Math.max(0, x); xx < Math.min(width, x + w); xx++) {
        const o = (yy * width + xx) * 3;
        pixels[o] = r;
        pixels[o + 1] = g;
        pixels[o + 2] = b;
      }
    }
  };
  const circle = (cx: number, cy: number, radius: number, color: Rgb): void => {
    for (let y = cy - radius; y <= cy + radius; y++) {
      for (let x = cx - radius; x <= cx + radius; x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) {
          fill(x, y, 1, 1, color);
        }
      }
    }
  };

  fill(0, 0, width, height, white);
  // Browser chrome.
  fill(0, 0, width, 12, [222, 226, 232]);
  circle(8, 6, 2, [90, 96, 105]);
  circle(16, 6, 2, [90, 96, 105]);
  circle(24, 6, 2, [90, 96, 105]);
  fill(40, 3, width - 52, 6, [255, 255, 255]);
  // Site header with a logo and nav links.
  fill(0, 12, width, 18, [248, 249, 251]);
  circle(13, 21, 5, [9, 105, 218]);
  fill(24, 19, 34, 5, [60, 66, 76]);
  for (const x of [150, 176, 202]) {
    fill(x, 19, 22, 5, [150, 156, 166]);
  }
  // Hero title, two lines of copy and a call-to-action button.
  fill(14, 40, 118, 11, [30, 34, 40]);
  fill(14, 59, 132, 4, [170, 176, 186]);
  fill(14, 68, 104, 4, [170, 176, 186]);
  fill(14, 86, 62, 16, [9, 105, 218]);
  fill(24, 92, 42, 4, [255, 255, 255]);
  // A card on the right.
  fill(164, 40, 62, 62, [255, 255, 255]);
  fill(164, 40, 62, 22, [214, 228, 250]);
  fill(170, 68, 50, 4, [170, 176, 186]);
  fill(170, 77, 38, 4, [170, 176, 186]);
  fill(170, 86, 44, 4, [170, 176, 186]);
  // Three feature tiles along the bottom.
  for (const x of [14, 96, 178]) {
    fill(x, 112, 48, 30, [244, 246, 249]);
    circle(x + 10, 122, 4, [9, 105, 218]);
    fill(x + 20, 119, 22, 3, [120, 126, 136]);
    fill(x + 8, 132, 32, 3, [170, 176, 186]);
  }

  // Raw scanlines with a filter byte each, as PNG's IDAT expects.
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(pixels.buffer, y * width * 3, width * 3).copy(raw, y * (width * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
