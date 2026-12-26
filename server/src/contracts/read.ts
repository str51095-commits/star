import { createRequire } from 'node:module';
import path from 'node:path';
import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas';
import JSZip from 'jszip';
import { AppError, badRequest } from '../lib/errors.js';
import { fitCanvas, Ocr } from './ocr.js';
import { parseContract, parseList, type Contract, type MaterialList, type Page, type Piece } from './parse.js';

/** 打开合同或材料清单，读出文字和位置，再交给 parse.ts 找内容。只在内存里处理，不保存文件。 */

interface Source {
  /** text：文件里本来就有文字，读得准；ocr：从图片认的，要更仔细地核对 */
  source: 'text' | 'ocr';
  /** 页数太多时只读了前面几页 */
  truncated: boolean;
}

export type ReadResult = Contract & Source;
export type ListResult = MaterialList & Source;

/** 读哪一种：怎么找内容、算不算读出来了、有几行物资 */
interface Kind<T> {
  parse: (pages: Page[]) => T;
  useful: (r: T) => boolean;
  /** 两段字隔多远还算一句话（字高的倍数）。清单的列多、排得密，要收紧，不然两列会粘在一起 */
  gap: number;
}
const CONTRACT: Kind<Contract> = { parse: parseContract, useful: (c) => c.items.length > 0 || c.supplier.name !== '', gap: 0.6 };
const LIST: Kind<MaterialList> = { parse: parseList, useful: (l) => l.items.length > 0, gap: 0.35 };

const MAX_PAGES = 8;
/** 图片最多 6000 万像素，再大会占太多内存 */
const MAX_PIXELS = 60_000_000;
const PDFJS = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')) + path.sep;

export const readContract = (file: Buffer): Promise<ReadResult> => read(file, CONTRACT);
export const readList = (file: Buffer): Promise<ListResult> => read(file, LIST);

async function read<T extends { items: unknown[] }>(file: Buffer, kind: Kind<T>): Promise<T & Source> {
  const done = (pages: Page[], source: 'text' | 'ocr', truncated: boolean) => ({ ...kind.parse(pages), source, truncated });
  if (file.toString('latin1', 0, 1024).includes('%PDF-')) return readPdf(file, kind);
  if (file.readUInt32BE(0) === 0x504b0304) return done(await docxPages(file), 'text', false);
  if (file.readUInt32BE(0) === 0xd0cf11e0) throw badRequest('这是旧版的 Word 文件（.doc）。请用 WPS 或 Word 打开，另存为 .docx 或 PDF 再上传');
  const size = imageSize(file);
  if (!size) throw badRequest('只能读 PDF、Word（.docx）和图片（JPG、PNG、WebP）');
  if (size.w * size.h > MAX_PIXELS) throw badRequest('图片太大了，请拍小一点或截图后再传');
  const img = await loadImage(file);
  const pages = await new PageReader(kind).read([async () => fitCanvas(img)]);
  return done(pages, 'ocr', false);
}


// ---------- 图片 ----------

/** 认字；第一页读不出物资表格时，试试转个方向（横着、倒着拍的） */
class PageReader {
  constructor(private kind: Pick<Kind<{ items: unknown[] }>, 'parse'>) {}
  private ocr: Promise<Ocr> | null = null;
  private turns = 0;

  async read(sources: Array<() => Promise<Canvas>>): Promise<Page[]> {
    const pages: Page[] = [];
    for (const [i, open] of sources.entries()) {
      const img = await open();
      let page = await this.page(img, this.turns);
      const score = (p: Page) => scoreOf(p, this.kind);
      if (i === 0 && score(page) < TABLE) {
        for (const t of [2, 1, 3]) {
          const other = await this.page(img, t);
          if (score(other) <= score(page)) continue;
          page = other;
          this.turns = t;
          if (score(page) >= TABLE) break;
        }
      }
      pages.push(page);
    }
    return pages;
  }

  private async page(img: Canvas, turns: number): Promise<Page> {
    this.ocr ??= Ocr.create();
    const c = turns ? rotate(img, turns) : img;
    const pieces = await (await this.ocr).read(c);
    return { width: c.width, height: c.height, pieces };
  }
}

/** 方向对不对：认出物资表格最可靠（倒着的字有时也能认，但位置是反的），其次看认出几个常见的词 */
const TABLE = 100;
function scoreOf(p: Page, kind: Pick<Kind<{ items: unknown[] }>, 'parse'>): number {
  const text = p.pieces.map((x) => x.text).join('\n');
  const words = ['合同', '甲方', '乙方', '供方', '需方', '数量', '单价', '金额', '规格', '名称', '合计', '报价'].filter((w) => text.includes(w)).length;
  return kind.parse([p]).items.length ? TABLE + words : words;
}

function rotate(img: Canvas, turns: number): Canvas {
  const c = turns % 2 ? createCanvas(img.height, img.width) : createCanvas(img.width, img.height);
  const g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2);
  g.rotate((turns * Math.PI) / 2);
  g.drawImage(img, -img.width / 2, -img.height / 2);
  return c;
}

/** 只看文件开头写的宽和高，不先解开图片 */
export function imageSize(b: Buffer): { w: number; h: number } | null {
  if (b.length < 30) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const n = b.readUInt32LE(21);
      return { w: (n & 0x3fff) + 1, h: ((n >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (b.readUInt16BE(0) !== 0xffd8) return null;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// ---------- PDF ----------

async function readPdf<T extends { items: unknown[] }>(file: Buffer, kind: Kind<T>): Promise<T & Source> {
  const done = (pages: Page[], source: 'text' | 'ocr') => ({ ...kind.parse(pages), source, truncated });
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(file),
    cMapUrl: path.join(PDFJS, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(PDFJS, 'standard_fonts') + path.sep,
    wasmUrl: path.join(PDFJS, 'wasm') + path.sep,
    maxImageSize: MAX_PIXELS,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    throw badRequest((err as Error).name === 'PasswordException' ? '这份 PDF 有打开密码，请先去掉密码再上传' : '这份 PDF 打不开，可能已经损坏');
  }
  const truncated = doc.numPages > MAX_PAGES;
  const list = Array.from({ length: Math.min(doc.numPages, MAX_PAGES) }, (_, i) => i + 1);

  const texts: Page[] = [];
  for (const n of list) {
    const page = await doc.getPage(n);
    const view = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const pieces: Piece[] = [];
    for (const it of content.items) {
      if (!('str' in it) || !it.str.trim()) continue;
      const [x, y] = view.convertToViewportPoint(it.transform[4], it.transform[5]) as [number, number];
      const h = it.height || Math.hypot(it.transform[2], it.transform[3]) || 10;
      pieces.push({ text: plainText(it.str), cx: x + it.width / 2, cy: y - h * 0.35, w: it.width, h });
    }
    texts.push({ width: view.width, height: view.height, straight: true, pieces: joinRuns(pieces, kind.gap) });
  }
  // 大部分页都有文字，而且能看懂，就不用认字了
  const chars = texts.map((p) => p.pieces.reduce((a, x) => a + x.text.length, 0));
  // 没几个字的页：里面没有图片就是空白页，不影响；有图片的可能是扫描件，要认字
  const images = [pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject];
  let readable = true;
  for (const [i, n] of chars.entries()) {
    if (n > 20 || !readable) continue;
    const ops = await (await doc.getPage(list[i]!)).getOperatorList();
    if (ops.fnArray.some((f) => images.includes(f))) readable = false;
  }
  if (readable && chars.some((n) => n > 20)) {
    const r = done(texts, 'text');
    if (kind.useful(r)) return r;
  }
  const pages = await new PageReader(kind).read(
    list.map((n) => async () => {
      const page = await doc.getPage(n);
      const one = page.getViewport({ scale: 1 });
      const view = page.getViewport({ scale: Math.min(4, 2400 / Math.max(one.width, one.height)) });
      const c = createCanvas(Math.ceil(view.width), Math.ceil(view.height));
      await page.render({ canvas: c as never, viewport: view, background: '#fff' }).promise;
      page.cleanup();
      return c;
    }),
  );
  return done(pages, 'ocr');
}

/**
 * 有些 PDF 把常用字存成了"部首"专用的字（⽀、⻓），看着一样，其实是另一个字，搜不到也对不上，换回常用字。
 * 前一段系统自带的换法能换，后一段要自己列。
 */
const RADICALS: Record<string, string> = Object.fromEntries(
  [...'⺟母⺠民⻁虎⻄西⻅见⻆角⻉贝⻋车⻌辶⻓长⻔门⻘青⻙韦⻚页⻛风⻜飞⻝食⻢马⻣骨⻤鬼⻥鱼⻦鸟⻧卤⻨麦⻩黄⻬齐⻮齿⻰龙⻳龟㬵胶'].reduce<string[][]>((a, c, i, all) => (i % 2 ? a : [...a, [c, all[i + 1]!]]), []),
);
export const plainText = (t: string) => t.replace(/[\u2f00-\u2fd5]/g, (c) => c.normalize('NFKC')).replace(/[\u2e80-\u2eff㬵]/g, (c) => RADICALS[c] ?? c);

/** PDF 里一句话常被拆成很多小段，挨得近的接起来 */
function joinRuns(list: Piece[], max: number): Piece[] {
  const out: Piece[] = [];
  const sorted = [...list].sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  const lines: Piece[][] = [];
  for (const p of sorted) {
    const line = lines.find((l) => Math.abs(l[0]!.cy - p.cy) < Math.min(l[0]!.h, p.h) * 0.4);
    if (line) line.push(p);
    else lines.push([p]);
  }
  for (const line of lines) {
    line.sort((a, b) => a.cx - a.w / 2 - (b.cx - b.w / 2));
    let cur: Piece | null = null;
    for (const p of line) {
      const gap = cur ? p.cx - p.w / 2 - (cur.cx + cur.w / 2) : Infinity;
      if (cur && gap < p.h * max) {
        const x0 = cur.cx - cur.w / 2;
        const x1 = Math.max(cur.cx + cur.w / 2, p.cx + p.w / 2);
        cur.text += (gap > p.h * 0.2 ? ' ' : '') + p.text.trim();
        cur.w = x1 - x0;
        cur.cx = (x0 + x1) / 2;
      } else {
        cur = { ...p, text: p.text.trim() };
        out.push(cur);
      }
    }
  }
  return out;
}

// ---------- Word（.docx）----------

/** Word 没有固定的位置，按"一段一行、表格一格一列"排出大概的位置就够用 */
async function docxPages(file: Buffer): Promise<Page[]> {
  let xml: string | undefined;
  try {
    const part = (await JSZip.loadAsync(file)).file('word/document.xml');
    const size = (part as unknown as { _data?: { uncompressedSize?: number } } | null)?._data?.uncompressedSize ?? 0;
    if (size > 50_000_000) throw badRequest('这份 Word 文件太大，请导出成 PDF 再上传');
    xml = await part?.async('string');
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw badRequest('这份 Word 文件打不开，可能已经损坏');
  }
  if (!xml) throw badRequest('只能读 PDF、Word（.docx）和图片（JPG、PNG、WebP）');

  const width = 1000;
  const h = 10;
  const pieces: Piece[] = [];
  let y = 0;
  const put = (text: string, x0: number, w: number, line: number) => {
    // 用制表符或一串空格隔开的，是左右并排的几段
    const parts = text.split(/\t+|\s{3,}/).filter((t) => t.trim());
    parts.forEach((t, i) => pieces.push({ text: t.trim(), w: w / parts.length, cx: x0 + (w / parts.length) * (i + 0.5), cy: line * h * 2, h }));
  };

  interface Table {
    rows: Array<Array<{ span: number; lines: string[]; below?: boolean }>>;
  }
  const tables: Table[] = [];
  let para = '';
  let inText = false;
  let skip = 0;
  for (const m of xml.matchAll(/<(\/?)(w:[A-Za-z]+|mc:Fallback)\b([^>]*?)(\/?)>|([^<]+)/g)) {
    const [, close, tag, attrs, empty, chars] = m;
    // 文本框会存两份，只读一份；删除线（修订里删掉的）不读
    if (tag === 'mc:Fallback' || tag === 'w:del') {
      if (!empty) skip += close ? -1 : 1;
      continue;
    }
    if (skip) continue;
    const table = tables.at(-1);
    const cell = table?.rows.at(-1)?.at(-1);
    if (chars !== undefined) {
      if (inText) para += decode(chars);
    } else if (tag === 'w:t') inText = !close && !empty;
    else if (tag === 'w:tab' && !close) para += '\t';
    else if (tag === 'w:br' && !close) {
      // 换行：表格里算同一格的下一行，正文里算新的一段
      if (cell) cell.lines.push(para);
      else if (para.trim()) put(para, 0, width, ++y);
      para = '';
    }
    else if (tag === 'w:p' && (close || empty)) {
      if (cell) cell.lines.push(para);
      else if (para.trim()) put(para, 0, width, ++y);
      para = '';
    } else if (tag === 'w:tbl' && !empty) {
      if (!close) tables.push({ rows: [] });
      else {
        const t = tables.pop()!;
        const outer = tables.at(-1)?.rows.at(-1)?.at(-1);
        if (outer) outer.lines.push(...t.rows.map((r) => r.map((c) => c.lines.join(' ')).join('\t')));
        else layTable(t);
      }
    } else if (tag === 'w:tr' && !close) table?.rows.push([]);
    else if (tag === 'w:tc' && !close) table?.rows.at(-1)?.push({ span: 1, lines: [] });
    else if (tag === 'w:vMerge' && cell) cell.below = !/w:val="restart"/.test(attrs ?? '');
    else if (tag === 'w:gridSpan' && cell) cell.span = Number(/w:val="(\d+)"/.exec(attrs ?? '')?.[1]) || 1;
  }
  function layTable(t: Table) {
    const cols = Math.max(1, ...t.rows.map((r) => r.reduce((a, c) => a + c.span, 0)));
    const unit = width / cols;
    // 竖着合并的格子，下面几行其实也是这个内容
    const above = new Map<number, string[]>();
    for (const r of t.rows) {
      let at = 0;
      for (const c of r) {
        if (c.below) c.lines = above.get(at) ?? [];
        above.set(at, c.lines);
        at += c.span;
      }
    }
    for (const r of t.rows) {
      let x = 0;
      let tall = 1;
      y++;
      for (const c of r) {
        const lines = c.lines.filter((l) => l.trim());
        // 物资表格里一格写几行的接起来；落款那种长内容的一行一行放
        const list = r.length > 2 ? [lines.join(' ')] : lines;
        list.forEach((l, i) => l.trim() && put(l, x * unit, c.span * unit, y + i));
        tall = Math.max(tall, list.length);
        x += c.span;
      }
      y += tall - 1;
    }
  }
  return [{ width, straight: true, pieces }];
}
const decode = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) =>
    name ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[String(name).toLowerCase()]! : String.fromCodePoint(Math.min(0x10ffff, hex ? parseInt(hex, 16) : Number(dec))),
  );
