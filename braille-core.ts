// Shared by the build (sharp) and the browser (canvas): grayscale pixels in, braille rows out.
// Each U+2800 cell is a 2×4 dot block. Bit layout per the Unicode braille block.
export const BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/**
 * gray: one byte per pixel (0 dark … 255 light), w×h.
 * Dots mark the minority tone so mostly-light images don't become a solid block.
 */
export function encode(gray: Uint8Array | Uint8ClampedArray, w: number, h: number, invert?: boolean): string[] {
  const px = Float32Array.from(gray, (v) => v / 255);
  let mean = 0;
  for (const v of px) mean += v;
  mean /= px.length || 1;
  const darkDots = invert ?? mean > 0.5;

  // Floyd–Steinberg. The dropout it causes is part of the look.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const old = px[i];
      const val = old < 0.5 ? 0 : 1;
      px[i] = val;
      const err = old - val;
      if (x + 1 < w) px[i + 1] += (err * 7) / 16;
      if (y + 1 < h) {
        if (x > 0) px[i + w - 1] += (err * 3) / 16;
        px[i + w] += (err * 5) / 16;
        if (x + 1 < w) px[i + w + 1] += err / 16;
      }
    }
  }

  const rows: string[] = [];
  for (let cy = 0; cy < h; cy += 4) {
    let line = '';
    for (let cx = 0; cx < w; cx += 2) {
      let code = 0;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          if (x >= w || y >= h) continue;
          const on = px[y * w + x] >= 0.5;
          if (on !== darkDots) code |= BITS[dy][dx];
        }
      }
      line += String.fromCharCode(0x2800 + code);
    }
    rows.push(line);
  }
  return rows;
}

/** Pixel grid size for a braille image `cols` cells wide that keeps the source aspect, with square dots. */
export function gridFor(cols: number, aspect: number) {
  const w = cols * 2;
  const h = Math.max(4, Math.round((w * aspect) / 4) * 4);
  return { w, h, cols, rows: h / 4 };
}

const LETTERS = '⠁⠃⠉⠙⠑⠋⠛⠓⠊⠚⠅⠇⠍⠝⠕⠏⠟⠗⠎⠞⠥⠧⠺⠭⠽⠵';

/** Grade 1 braille for labels: letters, digits (with number sign), spaces. Anything else is dropped. */
export function transliterate(text: string): string {
  let out = '';
  let inNumber = false;
  for (const ch of text.toLowerCase()) {
    if (ch >= 'a' && ch <= 'z') {
      out += LETTERS[ch.charCodeAt(0) - 97];
      inNumber = false;
    } else if (ch >= '0' && ch <= '9') {
      if (!inNumber) out += '⠼';
      out += LETTERS[(ch.charCodeAt(0) - 39) % 10]; // 1→a … 9→i, 0→j
      inNumber = true;
    } else if (ch === ' ') {
      out += '⠀';
      inNumber = false;
    } else if (ch === '-') {
      out += '⠤';
      inNumber = false;
    }
  }
  return out;
}
