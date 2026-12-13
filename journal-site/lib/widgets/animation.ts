import sharp from 'sharp';

const WIDTH = 480;
const FRAME_COUNT = 10;
const CAPTION_LIMIT = 1024;
const tones = {
  blue: '#74bbff',
  green: '#6be6ae',
  amber: '#ffd084',
  red: '#ff9a9f',
  violet: '#cec0ff',
  slate: '#b5c8df',
};

export interface AnimationPreview {
  title?: string;
  lines?: string[];
  badge?: string;
  tone?: keyof typeof tones;
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/gu, '').replace(/&([a-z]+|#39);/gu, (entity, name: string) => entities[name] ?? entity);
}

function cleanLine(text: string): string {
  return text.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, '').replace(/\s+/gu, ' ').trim();
}

function xmlText(text: string): string {
  return text.replace(/\p{Cc}/gu, '').replace(/[&<>]/gu, (char) => xmlEntities[char] ?? char);
}

function wrapLine(text: string, width: number, maxLines: number): string[] {
  const points = Array.from(text);
  const lines: string[] = [];
  while (points.length && lines.length < maxLines) {
    let end = Math.min(points.length, width);
    if (points.length > end) {
      const space = points.lastIndexOf(' ', end);
      if (space >= Math.floor(width / 2)) end = space;
    }
    lines.push(points.splice(0, end).join('').trimEnd());
    if (points[0] === ' ') points.shift();
  }
  if (points.length && lines.length) {
    const last = Array.from(lines[lines.length - 1]);
    lines[lines.length - 1] = `${last.slice(0, -1).join('')}…`;
  }
  return lines;
}

/** Подпись сохраняет весь текст уведомления и действующие ссылки. */
export async function renderCardAnimation(caption: string, preview?: AnimationPreview): Promise<Buffer | null> {
  const visible = visibleText(caption);
  if (!visible.trim() || visible.length > CAPTION_LIMIT) return null;

  const [first, ...rest] = visible.split('\n').map(cleanLine).filter((line) => /[\p{L}\p{N}]/u.test(line));
  const headline = cleanLine(preview?.title ?? first ?? 'Журнал');
  const details = (preview?.lines ?? rest).map(cleanLine).filter(Boolean);
  const badge = Array.from(cleanLine(preview?.badge ?? '')).slice(0, 6).join('');
  const title = wrapLine(headline, badge ? 19 : 23, 2);
  const lines = details.flatMap((line) => wrapLine(line, 34, 2)).slice(0, 4);
  const firstTitleY = 55;
  const firstDetailY = firstTitleY + (title.length - 1) * 38 + 34;
  const height = Math.max(128, firstDetailY + Math.max(0, lines.length - 1) * 27 + 32);
  const accent = tones[preview?.tone ?? 'blue'];
  const titleSvg = title.map((line, index) => `<text x="33" y="${firstTitleY + index * 38}" font-size="29" font-weight="700" fill="#f4f8ff">${xmlText(line)}</text>`).join('');
  const detailSvg = lines.map((line, index) => `<text x="33" y="${firstDetailY + index * 27}" font-size="21" fill="#bfcee3">${xmlText(line)}</text>`).join('');
  const badgeSvg = badge ? `<rect x="351" y="27" width="96" height="50" rx="13" fill="#25415c"/>
    <text x="399" y="60" text-anchor="middle" font-size="23" font-weight="700" fill="${accent}">${xmlText(badge)}</text>` : '';
  const background = `<g id="card"><rect width="480" height="${height}" fill="#111e30"/>
    <rect x="1" y="1" width="478" height="${height - 2}" rx="17" fill="#172940" stroke="#2c4562"/>
    <rect x="16" y="28" width="4" height="34" rx="2" fill="${accent}"/>
    ${titleSvg}${detailSvg}${badgeSvg}</g>`;

  const frames = Array.from({ length: FRAME_COUNT }, (_, index) => {
    const progress = (1 - Math.cos(index * 2 * Math.PI / FRAME_COUNT)) / 2;
    const glow = Math.round(44 + progress * 55);
    return `<g transform="translate(0 ${index * height})"><use href="#card" xlink:href="#card"/>
      <rect x="33" y="${height - 14}" width="${glow}" height="3" rx="1.5" fill="${accent}"/>
      ${badge ? '' : `<circle cx="433" cy="42" r="${9 + progress * 5}" fill="#25415c"/><circle cx="433" cy="42" r="5" fill="${accent}"/>`}</g>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${WIDTH}" height="${height * FRAME_COUNT}" font-family="DejaVu Sans, sans-serif">
    <defs>${background}</defs>${frames}</svg>`;
  const rgba = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
  return sharp(rgba, { raw: { width: WIDTH, height: height * FRAME_COUNT, channels: 4, pageHeight: height } })
    .gif({ loop: 0, delay: 120, colours: 64, effort: 1, dither: 0 })
    .toBuffer();
}
