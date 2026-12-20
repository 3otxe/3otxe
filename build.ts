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
  latest: { repo: string; message: string; at: string } | null;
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
      recent: repositories(first: 2, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, orderBy: { field: PUSHED_AT, direction: DESC }) {
        nodes { name defaultBranchRef { target { ... on Commit { history(first: 15) { nodes { messageHeadline committedDate } } } } } }
      }
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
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
    // the profile repo itself only gets the bot's card refreshes, so it never counts as what i'm working on
    latest: (() => {
      const r = arr(u.recent?.nodes, 'recent').find((n) => n?.name !== LOGIN);
      // release bumps are a bare version number, they say nothing about the work
      const c = r && arr(r.defaultBranchRef?.target?.history?.nodes ?? [], 'recent history').find((n) => !/^v?\d+(\.\d+)+\S*$/.test(String(n?.messageHeadline).trim()));
      return c ? { repo: str(r.name, 'repo name'), message: str(c.messageHeadline, 'commit message'), at: str(c.committedDate, 'commit date') } : null;
    })(),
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

function ago(iso: string, now: number): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (m < 60) return `${Math.max(1, m)}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  if (m < 43200) return `${Math.floor(m / 1440)}d ago`;
  return `${Math.floor(m / 43200)}mo ago`;
}

function clip(s: string, size: number, max: number, w: Weight = 'r'): string {
  if (width(s, size, w) <= max) return s;
  const out = [...s];
  while (out.length && width(`${out.join('').trimEnd()}…`, size, w) > max) out.pop();
  return `${out.join('').trimEnd()}…`;
}

/** The newest public commit, with its repo name embossed in braille on the right like a plaque. */
export function renderNow(live: Live, now: number): Card {
  const H = 132;
  const t = HOUSE;
  if (!live.latest) return { file: 'now.svg', width: W, height: H, svg: svg(W, H, t.wall, '', text(40, 74, 'nothing public lately', 15, t.ink3)) };
  const { repo, message, at } = live.latest;
  const dot = 4.2;
  const cells = transliterate(repo);
  const plaqueW = cells.length * dot * 3.4;
  const py = (H - dot * 3) / 2;
  const plaque = dotPath(cellDots(cells, W - 40 - plaqueW, py, plaqueW + 1, py + dot * 3 + 1, dot), '#4e4e4e', dot * 0.62);
  const maxText = W - 80 - plaqueW - 40;
  const body = [
    text(40, 50, `now · ${repo} · ${ago(at, now)}`, 12.5, t.ink3, 'm'),
    text(40, 88, clip(message, 22, maxText, 'm'), 22, t.ink, 'm', ' letter-spacing="-0.3"'),
    plaque,
  ].join('');
  return { file: 'now.svg', width: W, height: H, svg: svg(W, H, t.wall, '', body) };
}

const LINKS = ['linkedin', 'discord', 'telegram', 'spotify', 'ko-fi'];

/** One exit link as its own slab: the name, and the name again in braille, so the row matches the cards above. */
export function renderLink(label: string, last: boolean): Card {
  // the gap lives inside the image, so five images at exactly 20% with no whitespace end flush with the cards above
  const [LW, LH, gap] = [210, 52, last ? 0 : 5];
  const t = HOUSE;
  const dot = 1.9;
  const cells = transliterate(label);
  const bw = cells.length * dot * 3.4;
  const right = LW - gap - 16;
  const slab = `<rect width="${LW - gap}" height="${LH}" fill="${t.wall}"/>`;
  const name = text(18, 31, label, 14, t.ink, 'm');
  const braille = dotPath(cellDots(cells, right - bw, 23, bw + 1, 23 + dot * 3 + 1, dot), '#4e4e4e', dot * 0.62);
  return { file: `link-${label}.svg`, width: LW, height: LH, svg: svg(LW, LH, 'none', '', slab + name + braille) };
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
const cards = await Promise.all([renderHeader(portrait, live), renderNow(live, Date.now()), ...LINKS.map((l, i) => renderLink(l, i === LINKS.length - 1))].map(embedFonts));

await mkdir(new URL('cards/', import.meta.url), { recursive: true });
for (const c of cards) {
  await writeFile(new URL(`cards/${c.file}`, import.meta.url), c.svg);
  console.log(`${c.file.padEnd(20)} ${c.width}x${c.height}  ${(Buffer.byteLength(c.svg) / 1024).toFixed(1)} KB`);
}
