import { fromScaled, toScaled } from '../lib/decimal.js';
import { todayCN } from '../lib/dates.js';
import { cleanText, normalizeUnit } from '../lib/text.js';

/**
 * 从合同的文字里找出供应商、物资表格和合计。
 * 原则：读不准的留空，不猜；对不上的提醒，由人核对。
 */

/** 一段文字和它在页面上的位置（中心点） */
export interface Piece {
  text: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
}
export interface Page {
  width: number;
  pieces: Piece[];
}

export interface ContractItem {
  name: string;
  spec: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  /** 数量 × 单价 和合同上的金额是否一致；缺数字没法算时是 null */
  matches: boolean | null;
}
export interface Contract {
  supplier: { name: string; contact: string; phone: string };
  items: ContractItem[];
  /** 合同合计（元）。没读出来是空的 */
  total: string;
  /** 各项金额相加和合计是否一致 */
  totalMatches: boolean | null;
  /** 合同里关于运费的那句话 */
  freightNote: string;
  /** 运费写成表格里一行的，单独拿出来 */
  freight: string;
  expectedOn: string | null;
}

/** 合同里出现这个名字的一方是我们自己 */
const US = /星昊/;

type Column = 'seq' | 'name' | 'spec' | 'brand' | 'unit' | 'quantity' | 'price' | 'amount' | 'tax' | 'note';
const HEADERS: Array<[Column, RegExp]> = [
  ['seq', /^(序号|编号|序)$/],
  ['quantity', /数量/],
  ['price', /单价/],
  ['tax', /税率|税额/],
  ['amount', /金额|合价|总价|价税合计|^小计|^合计$/],
  ['name', /(产品|货物|物资|材料|商品|设备|货品)?名称|^品名|^(产品|货物|物资|材料|商品|设备)$/],
  ['spec', /规格|型号/],
  ['brand', /品牌|厂家|产地|厂商/],
  ['unit', /^(计量|计价)?单位$/],
  ['note', /备注|说明/],
];
function columnOf(text: string): Column | null {
  const t = text.replace(/[\s:：]/g, '');
  if (!t || t.length > 14 || /单位名称|甲方|乙方|供方|需方|公司/.test(t)) return null;
  return HEADERS.find(([, re]) => re.test(t))?.[0] ?? null;
}

/** "5,800.00 元""￥58" → "5800""58"；不是数字的返回空 */
export function numberIn(text: string, max = 6): string {
  const t = text
    .normalize('NFKC')
    .replace(/[\s,，¥￥]|人民币|元|整/g, '')
    // "¥" 常被认成字母 Y
    .replace(/^[YyＹ](?=\d)/, '')
    .replace(/。$/, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return '';
  const n = toScaled(t, max);
  return n === null ? '' : fromScaled(n, max);
}

const DIGITS = '零壹贰叁肆伍陆柒捌玖';
/** "伍仟捌佰元整" → "5800"；看不懂的返回空 */
export function chineseMoney(text: string): string {
  const t = text
    .replace(/\s/g, '')
    .replace(/[〇]/g, '零')
    .replace(/贰|弍|貳/g, '贰')
    .replace(/圆|園/g, '元')
    .replace(/[整正]$/, '');
  const m = /^([零壹贰叁肆伍陆柒捌玖拾佰仟万亿]+)元(?:零?([壹贰叁肆伍陆柒捌玖])角)?(?:零?([壹贰叁肆伍陆柒捌玖])分)?零?$/.exec(t.replace(/元零([壹贰叁肆伍陆柒捌玖]分)/, '元$1'));
  if (!m) return '';
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const ch of m[1]!) {
    const d = DIGITS.indexOf(ch);
    if (d >= 0) digit = d;
    else if (ch === '万' || ch === '亿') {
      total = ch === '亿' ? (total + section + digit) * 1e8 : total + (section + digit) * 1e4;
      section = digit = 0;
    } else {
      section += (digit || (ch === '拾' ? 1 : 0)) * { 拾: 10, 佰: 100, 仟: 1000 }[ch as '拾' | '佰' | '仟'];
      digit = 0;
    }
  }
  const fen = (total + section + digit) * 100 + (m[2] ? DIGITS.indexOf(m[2]) * 10 : 0) + (m[3] ? DIGITS.indexOf(m[3]) : 0);
  return Number.isSafeInteger(fen) ? fromScaled(BigInt(fen), 2) : '';
}
const CHINESE_MONEY = /[零〇壹贰弍貳叁肆伍陆柒捌玖拾佰仟万亿]{1,}[元圆](?:[零壹贰叁肆伍陆柒捌玖角分])*[整正]?/;

// ---------- 摆正、分行 ----------

/** 一整块文字里如果中间空了一大段，或者写着好几个表头，按空格拆开 */
function splitWide(p: Piece): Piece[] {
  const parts = p.text.split(/\s+/).filter(Boolean);
  if (parts.length < 2 || !parts.every((t) => columnOf(t) || numberIn(t))) return [p];
  const widths = parts.map((t) => [...t].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0));
  const all = widths.reduce((a, b) => a + b, 0) + (parts.length - 1) * 2;
  let at = p.cx - p.w / 2;
  return parts.map((text, i) => {
    const w = (widths[i]! / all) * p.w;
    const piece = { ...p, text, w, cx: at + w / 2 };
    at += w + (2 / all) * p.w;
    return piece;
  });
}

/** 表头窄的时候会折成两行（"计量单／位""单价／（元）"），接回成一个 */
function joinHeaders(pieces: Piece[]): Piece[] {
  const used = new Set<Piece>();
  const out: Piece[] = [];
  for (const a of [...pieces].sort((x, y) => x.cy - y.cy)) {
    if (used.has(a)) continue;
    let top = a;
    if (a.text.length <= 8 && !/[\d:：]/.test(a.text)) {
      const b = pieces.find((p) => p !== a && !used.has(p) && p.cy - a.cy > a.h * 0.6 && p.cy - a.cy < Math.max(a.h, p.h) * 1.8 && Math.abs(p.cx - a.cx) < Math.max(a.w, p.w) * 0.5);
      const known = columnOf(a.text);
      if (b && b.text.length <= 8 && !/[\d:：]/.test(b.text) && (known ? /^[(（].*[)）]?$/.test(b.text) : !columnOf(b.text)) && columnOf(a.text + b.text)) {
        used.add(b);
        top = { text: a.text + b.text, cx: (a.cx + b.cx) / 2, cy: (a.cy + b.cy) / 2, w: Math.max(a.w, b.w), h: b.cy - a.cy + (a.h + b.h) / 2 };
      }
    }
    out.push(top);
  }
  return out;
}

interface Header {
  cols: Array<{ key: Column; x0: number; x1: number }>;
  /** 表头这一行的倾斜程度：照片往往不是正的 */
  slope: number;
  y: number;
  h: number;
}

/** 找物资表格的表头：同一行里至少有"名称"，加上"数量"或"单价" */
function findHeader(pieces: Piece[]): Header | null {
  const heads = pieces.map((p) => ({ p, key: columnOf(p.text) })).filter((x): x is { p: Piece; key: Column } => x.key !== null);
  let best: Header | null = null;
  for (const a of heads) {
    if (a.key !== 'name') continue;
    // 假设不同的倾斜程度，看哪一种能把最多的表头连成一行
    for (const b of heads) {
      const slope = b === a ? 0 : (b.p.cy - a.p.cy) / (b.p.cx - a.p.cx || 1);
      if (Math.abs(slope) > 0.2) continue;
      const row = heads.filter((x) => Math.abs(x.p.cy - a.p.cy - slope * (x.p.cx - a.p.cx)) < Math.min(a.p.h, x.p.h) * 0.7);
      const cols = new Map<Column, Piece>();
      for (const x of row) if (!cols.has(x.key)) cols.set(x.key, x.p);
      if (!cols.has('quantity') && !cols.has('price')) continue;
      if (best && cols.size <= best.cols.length) continue;
      const pts = [...cols.values()];
      const mx = pts.reduce((s, p) => s + p.cx, 0) / pts.length;
      const my = pts.reduce((s, p) => s + p.cy, 0) / pts.length;
      const k = pts.reduce((s, p) => s + (p.cx - mx) * (p.cy - my), 0) / (pts.reduce((s, p) => s + (p.cx - mx) ** 2, 0) || 1);
      best = {
        cols: [...cols].map(([key, p]) => ({ key, x0: p.cx - p.w / 2, x1: p.cx + p.w / 2 })).sort((x, y) => x.x0 - y.x0),
        slope: k,
        y: my - k * mx,
        h: Math.max(...pts.map((p) => p.h)),
      };
    }
  }
  return best;
}

const TOTAL_ROW = /^(合计|总计|共计|总金额|合同总|价税合计|大写|小写|人民币|金额大写)|大写|合计金额/;
const CLAUSE = /^(注[:：]|备注[:：]|说明[:：]|第?[一二三四五六七八九十]+[，,、.．条]|\d+[、.．]\s*[\u4e00-\u9fa5]{4,})/;

/** 每一页：先找表头，再把下面的文字按列、按行放好 */
function readTable(pages: Page[]): { items: ContractItem[]; totals: string[] } {
  const items: ContractItem[] = [];
  const totals: string[] = [];
  let last: Header | null = null;
  let closed = false;
  for (const page of pages) {
    const pieces = joinHeaders(page.pieces.flatMap(splitWide));
    const found = findHeader(pieces);
    // 表格跨页时，下一页往往没有表头，沿用上一页的列
    let head: Header | null = found;
    if (!head && last && !closed) head = Object.assign({}, last as Header, { y: -Infinity });
    if (!head) continue;
    last = head;
    closed = false;
    const level = (p: Piece) => p.cy - head.slope * p.cx;
    const below = pieces.filter((p) => level(p) > head.y + head.h * 0.6).sort((a, b) => level(a) - level(b));
    const end = below.find((p) => TOTAL_ROW.test(p.text.replace(/\s/g, '')) || CLAUSE.test(p.text));
    const endY = end ? level(end) - end.h * 0.6 : Infinity;
    if (end) closed = true;
    if (end && TOTAL_ROW.test(end.text.replace(/\s/g, ''))) {
      const row = below.filter((p) => Math.abs(level(p) - level(end)) < end.h * 0.8);
      for (const p of row) {
        const n = numberIn(p.text.replace(/^.*?(小写|合计|总计)[^\d¥￥]*/, ''), 2);
        // 合计行里也可能有合计数量，只认金额那一列右边的
        if (n && columnAt(head, p) === 'amount') totals.push(n);
      }
    }
    const body = below.filter((p) => level(p) < endY).map((p) => ({ p, y: level(p), key: columnAt(head, p) }));

    // 有数字的行才算一种物资；名称、规格折成几行的，归到最近的那一行
    const anchors: Array<{ y: number; h: number }> = [];
    for (const { p, y, key } of body) {
      if (!['quantity', 'price', 'amount'].includes(key) || !/\d/.test(p.text)) continue;
      const near = anchors.find((a) => Math.abs(a.y - y) < Math.max(a.h, p.h) * 0.7);
      if (!near) anchors.push({ y, h: p.h });
    }
    const rows = anchors.map(() => new Map<Column, Array<{ p: Piece; y: number }>>());
    for (const { p, y, key } of body) {
      let n = -1;
      for (let i = 0; i < anchors.length; i++) if (n < 0 || Math.abs(anchors[i]!.y - y) < Math.abs(anchors[n]!.y - y)) n = i;
      if (n < 0 || Math.abs(anchors[n]!.y - y) > p.h * 4) continue;
      const cell = rows[n]!.get(key) ?? [];
      cell.push({ p, y });
      rows[n]!.set(key, cell);
    }
    for (const r of rows) {
      const cell = (k: Column) =>
        (r.get(k) ?? [])
          .sort((a, b) => (Math.abs(a.y - b.y) < a.p.h * 0.6 ? a.p.cx - b.p.cx : a.y - b.y))
          .map((x) => x.p.text)
          .join(k === 'name' || k === 'spec' ? ' ' : '');
      const item = toItem(cell);
      if (item) items.push(item);
    }
  }
  return { items, totals };
}

function columnAt(head: Header, p: Piece): Column {
  let best = head.cols[0]!;
  let min = Infinity;
  for (const c of head.cols) {
    // 离哪个表头近就归哪一列；压在表头正下方的距离是 0
    const d = p.cx < c.x0 ? c.x0 - p.cx : p.cx > c.x1 ? p.cx - c.x1 : 0;
    if (d < min) [best, min] = [c, d];
  }
  return best.key;
}

/** 中文之间因为折行、排版多出来的空格去掉 */
const tidy = (s: string) => cleanText(s).replace(/(?<=[\u4e00-\u9fa5]) (?=[\u4e00-\u9fa5])/g, '');

function toItem(cell: (k: Column) => string): ContractItem | null {
  const name = tidy(cell('name')).slice(0, 100);
  if (!name || TOTAL_ROW.test(name)) return null;
  let unit = cell('unit').replace(/\s/g, '');
  let q = cell('quantity');
  // "100 片" 写在一格里
  const both = /^([\d,.\s]+)([^\d,.\s]{1,4})$/.exec(q.trim());
  if (both) {
    q = both[1]!;
    unit ||= both[2]!;
  }
  const price = cell('price').replace(/元?\/.*$/, '');
  const quantity = numberIn(q, 3);
  const unitPrice = numberIn(price);
  const amount = numberIn(cell('amount'), 2);
  if (!quantity && !unitPrice && !amount) return null;
  return { name, spec: tidy(cell('spec')).slice(0, 150), unit: normalizeUnit(unit).slice(0, 10), quantity, unitPrice, amount, matches: check(quantity, unitPrice, amount) };
}

/** 数量 × 单价，四舍五入到分，和合同金额比；合同单价可能是四舍五入过的，差一点点（0.1%）不算错 */
function check(quantity: string, unitPrice: string, amount: string): boolean | null {
  if (!quantity || !unitPrice || !amount) return null;
  const x = toScaled(quantity, 6)! * toScaled(unitPrice, 6)!;
  const y = toScaled(amount, 2)! * 10n ** 10n;
  const diff = x > y ? x - y : y - x;
  return diff <= 10n ** 10n || diff * 1000n <= y;
}

// ---------- 双方、联系人 ----------

const SELLER = /(乙\s*方|供\s*方|卖\s*方|供\s*货\s*方|供\s*应\s*商|出\s*卖\s*人|供\s*货\s*单\s*位|销\s*售\s*方)/;
const BUYER = /(甲\s*方|需\s*方|买\s*方|采\s*购\s*方|购\s*货\s*方|买\s*受\s*人|订\s*货\s*方|购\s*买\s*方)/;
const SUFFIX = String.raw`(?:\s*[(（][^)）]{0,8}[)）]|\s*(?:单位)?(?:名\s*称|全\s*称))*\s*[:：]\s*`;
const NEXT_LABEL = /\s*(甲方|乙方|供方|需方|买方|卖方|签订|签约|合同编号|编号|日期|地址|联系|电话|法定|开户|账号|税号|统一社会)[^\s]{0,6}[:：].*$/;

/** 标签右边同一行的文字（标签和内容有时是分开的两块） */
function rightOf(page: Page, p: Piece): string {
  const right = page.pieces
    .filter((x) => x !== p && x.cx > p.cx && Math.abs(x.cy - p.cy) < Math.max(p.h, x.h) * 0.8 && x.cx - x.w / 2 - (p.cx + p.w / 2) < page.width * 0.15)
    .sort((a, b) => a.cx - b.cx)[0];
  return right && !/[:：]/.test(right.text) ? right.text : '';
}

function partyName(pages: Page[], role: RegExp): { name: string; label: { page: Page; piece: Piece } } | null {
  for (const page of pages) {
    for (const p of page.pieces) {
      const m = new RegExp(role.source + SUFFIX + '(.*)$').exec(p.text);
      if (!m || m.index > 4) continue;
      const name = tidy((m[2] || rightOf(page, p)).replace(NEXT_LABEL, '')).replace(/[，。；;、]+$/, '');
      if (name.replace(/[_\s]/g, '').length >= 4 && /[\u4e00-\u9fa5]/.test(name)) return { name: name.slice(0, 100), label: { page, piece: p } };
    }
  }
  return null;
}

function findSupplier(pages: Page[]): Contract['supplier'] {
  const seller = partyName(pages, SELLER);
  const buyer = partyName(pages, BUYER);
  let role = SELLER;
  let name = seller?.name ?? '';
  // 少数合同把我们写成乙方：对方才是供应商
  if (US.test(name)) {
    role = BUYER;
    name = buyer && !US.test(buyer.name) ? buyer.name : '';
  }
  if (!name) return { name: '', contact: '', phone: '' };
  return { name, ...contactOf(pages, role) };
}

/** 联系人和电话：只认落款里供应商那一边的 */
function contactOf(pages: Page[], role: RegExp): { contact: string; phone: string } {
  let contact = '';
  let phone = '';
  for (const page of pages) {
    const labels = page.pieces.flatMap((p) => {
      const mine = role.test(p.text.slice(0, 8)) && /[:：]/.test(p.text);
      const theirs = !mine && (SELLER.test(p.text.slice(0, 8)) || BUYER.test(p.text.slice(0, 8))) && /[:：]/.test(p.text);
      return mine || theirs ? [{ mine, x: p.cx - p.w / 2, y: p.cy }] : [];
    });
    for (const p of page.pieces) {
      const m = /^(联\s*系\s*人|委\s*托\s*代\s*理\s*人|代\s*理\s*人|电\s*话|联\s*系\s*电\s*话|联\s*系\s*方\s*式|手\s*机)[^:：]{0,6}[:：]\s*(.*)$/.exec(p.text);
      if (!m) continue;
      const x = p.cx - p.w / 2;
      const owner = labels.filter((l) => l.y < p.cy + p.h * 0.5 && Math.abs(l.x - x) < page.width * 0.15).sort((a, b) => b.y - a.y)[0];
      if (!owner?.mine) continue;
      const value = cleanText(m[2] || rightOf(page, p));
      const tel = /(?<!\d)(1[3-9]\d{9}|0\d{2,3}-?\d{7,8})(?!\d)/.exec(value.replace(/(?<=\d)\s(?=\d)/g, ''));
      if (tel) phone ||= tel[1]!;
      if (/人/.test(m[1]!)) {
        const who = /^[\u4e00-\u9fa5·]{2,6}/.exec(value.replace(/(?<=[\u4e00-\u9fa5]) (?=[\u4e00-\u9fa5])/g, ''))?.[0] ?? '';
        if (!/电话|签字|盖章|签章/.test(who)) contact ||= who;
      }
    }
  }
  return { contact, phone };
}

// ---------- 汇总 ----------

export function parseContract(pages: Page[]): Contract {
  const { items: rows, totals } = readTable(pages);
  const isFreight = (i: ContractItem) => /^(运费|运输费|运杂费|物流费)/.test(i.name) && i.amount !== '';
  const freightRow = rows.find(isFreight);
  const all = rows.filter((i) => i !== freightRow);
  const lines = pages.flatMap((p) => p.pieces.map((x) => x.text));

  const words = lines.map((t) => CHINESE_MONEY.exec(t.replace(/\s/g, ''))?.[0]).filter((t): t is string => !!t);
  const inWords = words.map(chineseMoney).filter(Boolean).sort((a, b) => Number(b) - Number(a))[0] ?? '';
  const total = totals.at(-1) ?? inWords;
  const same = (a: string, b: string) => toScaled(a, 2) === toScaled(b, 2);
  let totalMatches: boolean | null = null;
  if (total && all.length && all.every((i) => i.amount || (i.quantity && i.unitPrice))) {
    const sum = all.reduce((a, i) => a + (i.amount ? toScaled(i.amount, 2)! : (toScaled(i.quantity, 6)! * toScaled(i.unitPrice, 6)! + 5n * 10n ** 9n) / 10n ** 10n), freightRow ? toScaled(freightRow.amount, 2)! : 0n);
    totalMatches = sum === toScaled(total, 2);
  }
  // 大写和小写不一样，说明有一个读错了
  if (total && inWords && !same(total, inWords)) totalMatches = false;

  const text = lines.join('\n');
  const freight = [...text.matchAll(/[^。；;\n]*运\s*(?:输\s*|杂\s*)?费[^。；;\n]*/g)].map((m) => m[0].trim()).find((t) => t.length > 5) ?? '';
  const day = /(?:交货|到货|供货|发货|送货)(?:日期|时间|期限|期)?[^。；;\n\d]{0,10}(20\d{2})\s*[年.\-/]\s*(\d{1,2})\s*[月.\-/]\s*(\d{1,2})/.exec(text);
  const on = day ? `${day[1]}-${day[2]!.padStart(2, '0')}-${day[3]!.padStart(2, '0')}` : null;
  const real = on !== null && !Number.isNaN(Date.parse(on)) && new Date(on).toISOString().startsWith(on);
  return {
    supplier: findSupplier(pages),
    items: all.slice(0, 50),
    total,
    totalMatches,
    freightNote: cleanText(freight).replace(/^第?[一二三四五六七八九十]+[，,、.．条]\s*/, '').slice(0, 100),
    freight: freightRow?.amount ?? '',
    expectedOn: real && on >= todayCN() ? on : null,
  };
}
