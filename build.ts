import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as hb from 'harfbuzzjs';
import sharp from 'sharp';
import subsetFont from 'subset-font';
import { BITS, encode, transliterate } from './braille-core.ts';

type Tint = { wall: string; ink: string; ink3: string; emboss: string };
type Live = {
  avatarUrl: string;
  stars: number;
  commitsYear: number;
  contributions: number;
  weeks: { date: string; count: number }[][];
};
type Card = { file: string; width: number; height: number; svg: string };
type Weight = 'r' | 'm' | 's';

const LOGIN = '3otxe';
const W = 840;

const HOUSE: Tint = { wall: '#161616', ink: '#e8e6e3', ink3: '#878787', emboss: '#202020' };
const STATEMENT =
  'i write c++ and rust. i got into programming through reverse engineering and game memory, and now i mostly build native apps, lately in rust with gpui on windows. i also build and program robots.';
const DISCIPLINES = 'c++ · rust · reverse engineering · memory manipulation · robotics';

// ---------- live data: the only boundary, everything past it trusts the types ----------

const fail = (msg: string): never => {
  throw new Error(msg);
};
const num = (v: unknown, at: string): number => (Number.isFinite(v) ? (v as number) : fail(`${at} is not a number`));
const str = (v: unknown, at: string): string => (typeof v === 'string' ? v : fail(`${at} is not a string`));
const arr = (v: unknown, at: string): any[] => (Array.isArray(v) ? v : fail(`${at} is not an array`));

export async function fetchLive(token: string): Promise<Live> {
  if (!token) fail('GITHUB_TOKEN is empty');
  const query = `query($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      avatarUrl
      repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) { nodes { stargazerCount } }
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
      }
    }
  }`;
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'user-agent': 'profile-cards' },
    body: JSON.stringify({ query, variables: { login: LOGIN, from: `${new Date().getUTCFullYear()}-01-01T00:00:00Z`, to: new Date().toISOString() } }),
  });
  if (!res.ok) fail(`graphql answered ${res.status}`);
  const body = await res.json();
  if (body?.errors) fail(`graphql: ${JSON.stringify(body.errors).slice(0, 300)}`);
  const d = body?.data ?? fail('graphql returned no data');
  const u = d.user ?? fail('user missing');

  return {
    avatarUrl: str(u.avatarUrl, 'avatarUrl'),
    // shortcut: first 100 owned repos only, paginate if the account ever passes 100 public repos
    stars: arr(u.repositories?.nodes, 'repositories').reduce((s, r) => s + num(r?.stargazerCount, 'repo stars'), 0),
    commitsYear: num(u.contributionsCollection?.totalCommitContributions, 'commits'),
    contributions: num(u.contributionsCollection?.contributionCalendar?.totalContributions, 'contributions'),
    weeks: arr(u.contributionsCollection?.contributionCalendar?.weeks, 'weeks').map((w) =>
      arr(w?.contributionDays, 'days').map((d) => ({ date: str(d?.date, 'day date'), count: num(d?.contributionCount, 'day count') })),
    ),
  };
}

// ---------- type: DM Sans, measured with the real font ----------

const FONT_FILES: Record<Weight, string> = { r: 'DMSans-Regular.ttf', m: 'DMSans-Medium.ttf', s: 'DMSans-SemiBold.ttf' };
const fontData = Object.fromEntries(
  await Promise.all(Object.entries(FONT_FILES).map(async ([w, f]) => [w, await readFile(new URL(`fonts/${f}`, import.meta.url))])),
) as Record<Weight, Buffer>;
const shapers = Object.fromEntries(
  Object.entries(fontData).map(([w, buf]) => {
    const face = new hb.Face(new hb.Blob(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
    return [w, { font: new hb.Font(face), upem: face.upem }];
  }),
) as Record<Weight, { font: any; upem: number }>;

function width(s: string, size: number, w: Weight = 'r', tracking = 0): number {
  const { font, upem } = shapers[w];
  const b = new hb.Buffer();
  b.addText(s);
  b.guessSegmentProperties();
  hb.shape(font, b);
  const adv = b.getGlyphPositions().reduce((sum: number, p: any) => sum + p.xAdvance, 0);
  return (adv / upem) * size + tracking * [...s].length;
}

function wrap(s: string, size: number, max: number, w: Weight = 'r'): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of s.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && width(next, size, w) > max) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  return line ? [...lines, line] : lines;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function text(x: number, y: number, s: string, size: number, fill: string, w: Weight = 'r', extra = ''): string {
  return `<text x="${x}" y="${y}" class="${w}" font-size="${size}" fill="${fill}"${extra}>${esc(s)}</text>`;
}

// ---------- braille ----------

const round = (n: number) => Math.round(n * 100) / 100;

function dotPath(pts: [number, number][], color: string, diameter: number, cls = ''): string {
  if (!pts.length) return '';
  let d = '';
  let [px, py] = [0, 0];
  for (const [x, y] of pts) {
    d += d ? `m${round(x - px)} ${round(y - py)}h0` : `M${round(x)} ${round(y)}h0`;
    [px, py] = [x, y];
  }
  return `<path${cls ? ` class="${cls}"` : ''} d="${d}" stroke="${color}" stroke-width="${diameter}" stroke-linecap="round"/>`;
}

/** Dithered image: every pixel of the braille grid is one dot slot, no gap between cells. */
function imageDots(rows: string[], ox: number, oy: number, pitch: number): [number, number][] {
  const out: [number, number][] = [];
  for (let y = 0; y < rows.length * 4; y++) {
    const row = rows[y >> 2];
    for (let x = 0; x < row.length * 2; x++) {
      if ((row.charCodeAt(x >> 1) - 0x2800) & BITS[y & 3][x & 1]) out.push([ox + x * pitch + pitch / 2, oy + y * pitch + pitch / 2]);
    }
  }
  return out;
}

/** Embossed text: real braille cells with the gaps between them, filling a box like the portfolio's foyer wall. */
function cellDots(cells: string, x0: number, y0: number, boxW: number, boxH: number, dot: number): [number, number][] {
  const [cellW, lineH] = [dot * 3.4, dot * 5.6];
  const perLine = Math.floor(boxW / cellW);
  const out: [number, number][] = [];
  for (let i = 0, line = 0; y0 + line * lineH + dot * 3 < boxH; line++) {
    for (let c = 0; c < perLine; c++, i++) {
      const code = cells.charCodeAt(i % cells.length) - 0x2800;
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 2; dx++) {
        if (code & BITS[dy][dx]) out.push([x0 + c * cellW + dx * dot, y0 + line * lineH + dy * dot]);
      }
    }
  }
  return out;
}

async function dither(input: Buffer | string, w: number, h: number, normalise = false): Promise<string[]> {
  let img = sharp(input).flatten({ background: '#ffffff' }).resize(w, h, { fit: 'cover', position: 'top' }).grayscale();
  if (normalise) img = img.normalise();
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  return encode(data, info.width, info.height);
}

// ---------- cards ----------

function svg(width: number, height: number, wall: string, css: string, body: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<style>.r{font-family:dm-r,'DM Sans',sans-serif}.m{font-family:dm-m,'DM Sans',sans-serif;font-weight:500}.s{font-family:dm-s,'DM Sans',sans-serif;font-weight:600}${css}</style>` +
    `<rect width="${width}" height="${height}" fill="${wall}"/>${body}</svg>`
  );
}

const PORTRAIT = { side: 236, pitch: 2, x: 40, y: 42 };

export function renderHeader(portrait: string[], live: Live): Card {
  const H = 320;
  const t = HOUSE;
  const wall = dotPath(cellDots(transliterate(`${STATEMENT} ${DISCIPLINES} `), 14, 16, W - 28, H - 10, 2.6), t.emboss, 1.6);

  const pts = imageDots(portrait, PORTRAIT.x, PORTRAIT.y, PORTRAIT.pitch);
  const buckets: [number, number][][] = Array.from({ length: 6 }, () => []);
  pts.forEach((p, i) => buckets[(i * 7919) % 6].push(p));
  const face = buckets.map((b, i) => dotPath(b, t.ink, 1.5, `d d${i}`)).join('');
  const css =
    '@media (prefers-reduced-motion:no-preference){.d{animation:develop .6s ease-out both}' +
    buckets.map((_, i) => `.d${i}{animation-delay:${(i * 0.12).toFixed(2)}s}`).join('') +
    '@keyframes develop{from{opacity:0}}}';
  // the wall stops where the portrait and the text sit, like the foyer's plaster around the frame
  const plaster = `<rect x="${PORTRAIT.x - 10}" y="${PORTRAIT.y - 10}" width="${PORTRAIT.side + 20}" height="${PORTRAIT.side + 20}" fill="${t.wall}"/>`;

  const tx = PORTRAIT.x + PORTRAIT.side + 40;
  const lines = wrap(STATEMENT, 15.5, W - tx - 40);
  const nameY = 108;
  const bodyY = nameY + 40;
  const after = bodyY + (lines.length - 1) * 24;
  const textBlock = [
    text(tx, nameY, 'saba', 76, t.ink, 's', ' letter-spacing="-3"'),
    ...lines.map((l, i) => text(tx, bodyY + i * 24, l, 15.5, t.ink)),
    text(tx, after + 32, DISCIPLINES, 12.5, t.ink3),
    text(tx, after + 56, `${live.commitsYear} commits this year · ${live.stars} stars · saba.fly.dev`, 12.5, t.ink3),
  ].join('');
  const back = `<rect x="${tx - 14}" y="${nameY - 62}" width="${W - tx}" height="${after + 70 - nameY + 62}" fill="${t.wall}"/>`;

  return { file: 'header.svg', width: W, height: H, svg: svg(W, H, t.wall, css, wall + plaster + back + face + textBlock) };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The contribution calendar as embossed dots: an empty day is a faint dot in the wall, a busy one a big ink dot. */
export function renderYear(live: Live): Card {
  const H = 178;
  const t = HOUSE;
  const pitch = 13;
  const counts = live.weeks.flat().map((d) => d.count).filter((c) => c > 0).sort((a, b) => a - b);
  // levels by quartile of active days, so one huge day doesn't flatten the rest
  const cut = [0.25, 0.5, 0.75].map((q) => counts[Math.floor(q * (counts.length - 1))] ?? 1);
  const level = (c: number) => (c === 0 ? 0 : 1 + cut.filter((v) => c > v).length);
  const sizes = [2, 3.2, 4.6, 6, 7.6];
  const colors = ['#2a2a2a', '#6f6e6c', '#9d9b98', '#c8c6c3', t.ink];
  const gx = Math.round((W - live.weeks.length * pitch) / 2);
  const gy = 72;

  const byLevel: [number, number][][] = sizes.map(() => []);
  const months: string[] = [];
  live.weeks.forEach((week, wi) => {
    for (const d of week) {
      const day = new Date(`${d.date}T00:00:00Z`);
      byLevel[level(d.count)].push([gx + wi * pitch + pitch / 2, gy + day.getUTCDay() * pitch + pitch / 2]);
      if (day.getUTCDate() === 1) months.push(text(gx + wi * pitch + 2, gy - 12, MONTHS[day.getUTCMonth()], 11, t.ink3));
    }
  });
  const dots = byLevel.map((pts, i) => dotPath(pts, colors[i], sizes[i])).join('');
  const year = live.weeks[0]?.[0]?.date.slice(0, 4) ?? '';
  const head = text(gx, 34, `${live.contributions} contributions in ${year}`, 13, t.ink3, 'm');
  return { file: 'year.svg', width: W, height: H, svg: svg(W, H, t.wall, '', head + months.join('') + dots) };
}

// ---------- fonts: subset each card to the letters it uses ----------

async function embedFonts(card: Card): Promise<Card> {
  const used: Record<Weight, string> = { r: '', m: '', s: '' };
  for (const [, w, s] of card.svg.matchAll(/<text [^>]*class="([rms])"[^>]*>([^<]*)<\/text>/g)) {
    used[w as Weight] += s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  let faces = '';
  for (const w of Object.keys(used) as Weight[]) {
    if (!used[w]) continue;
    const sub = await subsetFont(fontData[w], [...new Set(used[w])].join(''), { targetFormat: 'woff2' });
    faces += `@font-face{font-family:dm-${w};src:url(data:font/woff2;base64,${sub.toString('base64')}) format("woff2")}`;
  }
  return { ...card, svg: card.svg.replace('<style>', `<style>${faces}`) };
}

// ---------- main ----------

let live: Live;
let avatar: Buffer;
try {
  live = await fetchLive(process.env.GITHUB_TOKEN ?? '');
  const res = await fetch(`${live.avatarUrl}${live.avatarUrl.includes('?') ? '&' : '?'}s=460`);
  if (!res.ok) fail(`avatar answered ${res.status}`);
  avatar = Buffer.from(await res.arrayBuffer());
} catch (err) {
  console.error(`fetch failed, cards left as they were: ${(err as Error).message}`);
  process.exit(1);
}

const portrait = await dither(avatar, PORTRAIT.side / PORTRAIT.pitch, PORTRAIT.side / PORTRAIT.pitch, true);
const cards = await Promise.all([renderHeader(portrait, live), renderYear(live)].map(embedFonts));

await mkdir(new URL('cards/', import.meta.url), { recursive: true });
for (const c of cards) {
  await writeFile(new URL(`cards/${c.file}`, import.meta.url), c.svg);
  console.log(`${c.file.padEnd(20)} ${c.width}x${c.height}  ${(Buffer.byteLength(c.svg) / 1024).toFixed(1)} KB`);
}
