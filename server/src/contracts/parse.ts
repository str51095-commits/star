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
  height?: number;
  /** 电子版的文字一定是正的；照片和扫描件会歪 */
  straight?: boolean;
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
  /** 合同上另外写的件数。组件按瓦计价时：quantity 是总瓦数，这里是多少块 */
  pieces: { quantity: string; unit: string } | null;
  /** 材料清单里它上面的分组标题（一、主要设备）；合同不用 */
  group?: string;
}
/** 项目材料清单里的一行 */
export interface ListItem {
  group: string;
  name: string;
  spec: string;
  unit: string;
  quantity: string;
}
export interface MaterialList {
  items: ListItem[];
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
  /** 合同写了优惠时，各项相加比合计多出来的钱 */
  discount: string;
  expectedOn: string | null;
}

/** 合同里出现这个名字的一方是我们自己 */
const US = /星昊/;

type Column = 'seq' | 'name' | 'spec' | 'detail' | 'grade' | 'length' | 'unit' | 'quantity' | 'price' | 'amount' | 'other';
const HEADERS: Array<[Column, RegExp]> = [
  ['seq', /^(序号|编号|序)$/],
  ['other', /税率|税额|^税金|单(件|根|支|块|位)?重|备注|说明|品牌|厂家|产地|厂商|日期|交期|货期|质保/],
  ['price', /单价/],
  ['length', /^(单根)?长度/],
  ['quantity', /数量|[件根块支片台]数|重量|总重|净重|吨位|总功率|合计功率|总容量|工程量/],
  ['amount', /金额|合价|总价|总计|价税合计|^小计|^合计([(（].*)?$/],
  ['name', /名称|^品名|^(产品|货物|货品|物资|材料|商品|设备|品种|品项|构件|部件|内容|采购内容)$/],
  ['spec', /规格|型号/],
  ['grade', /材质/],
  ['detail', /参数|配置|技术要求|描述|尺寸/],
  ['unit', /^(计量|计价)?单位$/],
];
function columnOf(text: string): Column | null {
  const t = text.replace(/[\s:：]/g, '');
  if (!t || t.length > 14 || /单位名称|甲方|乙方|供方|需方|公司/.test(t)) return null;
  return HEADERS.find(([, re]) => re.test(t))?.[0] ?? null;
}
/** 含税、不含税各写一列时，用含税的 */
const TAX = /^(不含税|含税|除税|未税|税前|税后)(单价|价格?|金额|合价|总价)?([(（]元[)）])?$/;
const taxOf = (t: string) => (/不含税|除税|未税|税前/.test(t) ? 0 : /含税|税后|价税/.test(t) ? 2 : 1);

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
      const whole = b && columnOf(a.text + b.text) === known && /^(序号|(产品|货物|物资|材料|商品|设备|货品)名称|规格型号|型号规格)$/.test(a.text + b.text);
      const fits = b && (whole || (known ? /^[(（].*[)）]?$/.test(b.text) : !columnOf(b.text) || TAX.test(a.text)));
      if (b && fits && b.text.length <= 8 && !/[\d:：]/.test(b.text) && columnOf(a.text + b.text)) {
        used.add(b);
        top = { text: a.text + b.text, cx: (a.cx + b.cx) / 2, cy: (a.cy + b.cy) / 2, w: Math.max(a.w, b.w), h: b.cy - a.cy + (a.h + b.h) / 2 };
      }
    }
    out.push(top);
  }
  return out;
}

interface Col {
  key: Column;
  text: string;
  x0: number;
  x1: number;
}
interface Header {
  cols: Col[];
  /** 表头这一行的倾斜程度：照片往往不是正的 */
  slope: number;
  y: number;
  h: number;
}
const median = (sorted: number[]) => (sorted.length ? (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2 : 0);
const colOf = (p: Piece, key: Column, text = p.text): Col => ({ key, text: text.replace(/\s/g, ''), x0: p.cx - p.w / 2, x1: p.cx + p.w / 2 });

/** 找物资表格的表头：同一行里至少有"名称"，加上"数量"或"单价" */
function findHeader(pieces: Piece[], straight: boolean): Header | null {
  const heads = pieces.map((p) => ({ p, key: columnOf(p.text) })).filter((x): x is { p: Piece; key: Column } => x.key !== null);
  let best: Header | null = null;
  // 没有写"名称"的：有数量又有单价的那一行也是表头，名称是哪一列到后面再定
  const lead: Column = heads.some((h) => h.key === 'name' && heads.some((x) => x !== h && (x.key === 'quantity' || x.key === 'price') && Math.abs(x.p.cy - h.p.cy) < Math.abs(x.p.cx - h.p.cx) * 0.2 + h.p.h)) ? 'name' : 'quantity';
  for (const a of heads) {
    if (a.key !== lead) continue;
    // 假设不同的倾斜程度，看哪一种能把最多的表头连成一行
    for (const b of heads) {
      const slope = b === a ? 0 : (b.p.cy - a.p.cy) / (b.p.cx - a.p.cx || 1);
      if (Math.abs(slope) > 0.2 || (straight && b !== a)) continue;
      const row = heads.filter((x) => Math.abs(x.p.cy - a.p.cy - slope * (x.p.cx - a.p.cx)) < Math.min(a.p.h, x.p.h) * 0.7);
      const cols = new Map<Column, Piece>();
      for (const x of row) if (!cols.has(x.key)) cols.set(x.key, x.p);
      if (lead === 'name' ? !cols.has('quantity') && !cols.has('price') : !cols.has('price') || cols.size < 3) continue;
      if (best && row.length <= best.cols.length) continue;
      const pts = [...cols.values()];
      // 用两两之间倾斜的中位数：个别表头折行、高低不齐时不受影响
      const slopes = pts.flatMap((p, i) => pts.slice(i + 1).map((q) => (q.cy - p.cy) / (q.cx - p.cx || 1))).sort((x, y) => x - y);
      const k = straight ? 0 : median(slopes);
      best = {
        cols: row.map((x) => colOf(x.p, x.key)),
        slope: k,
        y: median(pts.map((p) => p.cy - k * p.cx).sort((x, y) => x - y)),
        h: Math.max(...pts.map((p) => p.h)),
      };
    }
  }
  return best && completeHeader(best, pieces);
}

/** 补上其余的列：高低错开的（两层表头）、不认识的，免得它们的内容混进旁边的列 */
function completeHeader(head: Header, pieces: Piece[]): Header {
  const level = (p: Piece) => p.cy - head.slope * p.cx;
  const free = (p: Piece) => head.cols.every((c) => p.cx + p.w / 2 < c.x0 || p.cx - p.w / 2 > c.x1);
  const near = (p: Piece, k: number) => Math.abs(level(p) - head.y) < Math.max(p.h, head.h) * k;
  const cols = [...head.cols];
  let bottom = head.y;
  for (const p of pieces) {
    const key = columnOf(p.text);
    if (key ? !near(p, 1.7) || !free(p) : !near(p, 0.7) || !free(p) || p.text.length > 12 || /\d{3}/.test(p.text)) continue;
    cols.push(colOf(p, key ?? 'other'));
  }
  // 第二层：单价、金额下面再分"不含税""含税"
  const subs = pieces.filter((p) => TAX.test(p.text.replace(/\s/g, '')) && level(p) > head.y - head.h * 0.5 && level(p) < head.y + head.h * 3.2 && !cols.some((c) => c.text === p.text.replace(/\s/g, '') && Math.abs((c.x0 + c.x1) / 2 - p.cx) < 1));
  const parents = new Map<Piece, Col>();
  for (const p of subs) {
    const near2 = cols.filter((c) => c.key === 'price' || c.key === 'amount').sort((a, b) => Math.abs((a.x0 + a.x1) / 2 - p.cx) - Math.abs((b.x0 + b.x1) / 2 - p.cx))[0];
    if (near2) parents.set(p, near2);
  }
  for (const parent of new Set(parents.values())) {
    const mine = subs.filter((p) => parents.get(p) === parent);
    if (mine.length < 2) continue;
    cols.splice(cols.indexOf(parent), 1, ...mine.map((p) => colOf(p, parent.key, parent.text + p.text)));
    bottom = Math.max(bottom, ...mine.map(level));
  }
  cols.sort((a, b) => a.x0 - b.x0);
  // 只写了长度、没写数量的，长度就是数量
  if (!cols.some((c) => c.key === 'quantity')) cols.filter((c) => c.key === 'length').forEach((c) => (c.key = 'quantity'));
  if (!cols.some((c) => c.key === 'name')) {
    const at = cols.findIndex((c) => c.key === 'quantity');
    const name = cols.slice(0, at).find((c) => c.key === 'other' && columnOf(c.text) === null) ?? cols.find((c) => c.key === 'detail') ?? cols.find((c) => c.key === 'spec');
    if (name) name.key = 'name';
  }
  return { ...head, y: bottom, cols };
}

const SUBTOTAL = /^(本页|分项|分部)?小计|小计[:：]?$/;
/** 表格里的分组标题：（一）电缆部分、二、桥架 */
const GROUP = /^[(（]?[一二三四五六七八九十]+[)）、.．]?\s*[^:：，。；]{0,14}$/;
const TOTAL_ROW = /^(合计|总计|共计|总金额|合同总|价税合计|大写|小写|人民币|金额大写|优惠后|折后|最终)|大写|合计金额/;
const CLAUSE = /^(注[:：]|备注[:：]|说明[:：]|第?[一二三四五六七八九十]+[，,、.．条]|\d+[、.．]\s*[\u4e00-\u9fa5]{4,})/;

/** 材料清单的分组标题常带一长串说明：三、支架和固定（彩钢瓦平铺，打孔固定） */
const LIST_GROUP = /^[(（]?[一二三四五六七八九十]+[)）、.．]\s*[^:：。；]{1,40}$/;

interface Section {
  /** 材料清单：没有单价金额，分组标题要记下来 */
  list?: boolean;
  /** 读到哪个分组了，跨页时接着用 */
  group?: string;
  head: Header;
  rows: Row[];
  totals: Array<Array<{ p: Piece; col: Col }>>;
}
interface Row {
  y: number;
  cells: Map<Col, Piece[]>;
  nameY: number | null;
  name: string;
  group?: string;
}

/** 每一页：先找表头，再把下面的文字按列、按行放好 */
function readTable(pages: Page[], list = false): Array<{ items: ContractItem[]; total: string }> {
  const sections: Section[] = [];
  let open: Section | null = null;
  for (const page of pages) {
    let rest = joinHeaders(page.pieces.flatMap(splitWide));
    // 一页里可能有好几张表
    for (let n = 0; n < 5 && rest.length; n++) {
      const head = findHeader(rest, !!page.straight);
      const level = (p: Piece) => p.cy - (head?.slope ?? 0) * p.cx;
      // 表格跨页时，下一页往往没有表头，沿用上一页的列
      if (open && n === 0) {
        const above = head ? rest.filter((p) => level(p) < head.y - head.h * 2) : rest;
        if (!readRows({ ...open.head, slope: head?.slope ?? open.head.slope, y: -Infinity }, above, open, !!page.straight).closed && !head) break;
      }
      if (!head) {
        open = null;
        break;
      }
      const section: Section = { head, rows: [], totals: [], ...(list && { list, group: open?.group }) };
      const below = rest.filter((p) => level(p) > head.y + head.h * 0.6);
      const r = readRows(head, below, section, !!page.straight);
      sections.push(section);
      open = r.closed ? null : section;
      if (!r.closed) break;
      rest = r.rest;
    }
  }
  const out = sections.map(finish).filter((x) => x.items.length);
  // 一张表里有好几个合计（小计、优惠后）时，以最后一个为准
  return out.map((x) => ({ items: x.items, total: x.totals.at(-1) ?? '' }));
}

const compact = (p: Piece) => p.text.replace(/\s/g, '');

/**
 * 斜着拍的照片，越往下歪的角度越不一样。用左右相邻的字一段一段地量，得出每个高度的倾斜程度，
 * 不然行很密的表格会把上一行的名称配给下一行的数量。
 */
function leveler(pieces: Piece[], slope: number, straight: boolean): (p: Piece) => number {
  if (straight) return (p) => p.cy;
  const links: Array<{ y: number; k: number }> = [];
  for (const a of pieces) {
    let near: Piece | null = null;
    for (const b of pieces) {
      const dx = b.cx - a.cx;
      if (dx <= a.h || Math.abs(b.cy - a.cy - slope * dx) > Math.min(a.h, b.h) * 0.5 || dx > a.h * 12) continue;
      if (!near || b.cx < near.cx) near = b;
    }
    if (near) links.push({ y: a.cy, k: (near.cy - a.cy) / (near.cx - a.cx) });
  }
  if (links.length < 12) return (p) => p.cy - slope * p.cx;
  links.sort((a, b) => a.y - b.y);
  const mid = links.length >> 1;
  const at = (list: typeof links) => ({ y: median(list.map((l) => l.y)), k: median(list.map((l) => l.k).sort((a, b) => a - b)) });
  const [top, bottom] = [at(links.slice(0, mid)), at(links.slice(mid))];
  const b = bottom.y - top.y > 1 ? (bottom.k - top.k) / (bottom.y - top.y) : 0;
  const a = top.k - b * top.y;
  return (p) => (p.cy - a * p.cx) / (1 + b * p.cx);
}

function readRows(head: Header, pieces: Piece[], into: Section, straight: boolean): { closed: boolean; rest: Piece[] } {
  const level = leveler(pieces, head.slope, straight);
  const sorted = [...pieces].sort((a, b) => level(a) - level(b));
  const beside = (p: Piece) => sorted.filter((x) => Math.abs(level(x) - level(p)) < Math.max(p.h, x.h) * 0.7);
  const isNumber = (key: Column) => key === 'quantity' || key === 'price' || key === 'amount';
  const numbers = (list: Piece[]) => list.filter((p) => isNumber(columnAt(head, p).key) && numberIn(p.text.replace(/[^\d.,]+$/, ''))).length;

  // 正文条款开始的地方，表格就结束了；表格里的分组标题（一、电缆部分）不算
  const isGroup = (p: Piece) => (into.list ? LIST_GROUP : GROUP).test(compact(p));
  const clause = sorted.find((p) => {
    if (!CLAUSE.test(p.text)) return false;
    if (!isGroup(p)) return true;
    const next = sorted.find((x) => level(x) > level(p) + p.h && numbers(beside(x)) >= (into.list ? 1 : 2));
    return !next || level(next) - level(p) > p.h * 6;
  });
  let limit = clause ? level(clause) - clause.h * 0.6 : Infinity;
  // 下面又出现一个不一样的表头，是另一张表了
  const texts = new Set(head.cols.map((c) => c.text));
  const again = sorted.find((p) => columnOf(p.text) === 'quantity' && beside(p).filter((x) => columnOf(x.text)).length >= 3 && beside(p).some((x) => columnOf(x.text) && !texts.has(compact(x))));
  if (again) limit = Math.min(limit, level(again) - again.h * 0.7);
  const inside = sorted.filter((p) => level(p) < limit);
  const totals = inside.filter((p) => TOTAL_ROW.test(compact(p)) && p.text.length < 60 && !/。|[%％]?(作为|支付|付款|预付)/.test(p.text));
  const last = totals.at(-1);
  const endY = last ? level(last) + last.h * 0.7 : limit;

  const drop = new Set<Piece>(totals.flatMap(beside));
  const groups: Array<{ y: number; text: string }> = [];
  for (const p of inside) {
    if (SUBTOTAL.test(compact(p))) beside(p).forEach((x) => drop.add(x));
    else if (isGroup(p) && /[)）、.．]|^[一二三四五六七八九十]+$/.test(compact(p)) && !numbers(beside(p))) {
      beside(p).forEach((x) => drop.add(x));
      groups.push({ y: level(p), text: compact(p).replace(/^[(（]?[一二三四五六七八九十]+[)）、.．]+/, '') });
    }
    // 重复的表头
    else if (head.cols.some((c) => c.text === compact(p) && c.key !== 'other')) drop.add(p);
  }
  const cells = inside.filter((p) => !drop.has(p) && level(p) < endY);
  // 清单下面的页脚常常横跨好几列，分列时不看它，不然几列会混成一列
  const lastRow = into.list ? Math.max(...cells.filter((p) => isNumber(columnAt(head, p).key) && numberIn(p.text)).map((p) => level(p) + p.h * 1.2)) : Infinity;
  const locate = locator(head, cells.filter((p) => level(p) <= lastRow));
  for (const p of totals) into.totals.push(beside(p).map((x) => ({ p: x, col: locate(x) })));
  const body = cells.map((p) => ({ p, y: level(p), col: locate(p) }));

  // 有数字的行才算一种物资
  const anchors: Array<{ y: number; h: number }> = [];
  for (const { p, y, col } of body) {
    if (!isNumber(col.key) || !/\d/.test(p.text)) continue;
    if (!anchors.some((a) => Math.abs(a.y - y) < Math.max(a.h, p.h) * 0.7)) anchors.push({ y, h: p.h });
  }
  if (!anchors.length) return { closed: !!(last || clause || again), rest: sorted.filter((p) => level(p) > endY) };
  const rows: Row[] = anchors.map((a) => ({ y: a.y, cells: new Map(), nameY: null, name: '' }));

  // 名称、规格会折成好几行：看整格是居中、靠上还是靠下，选最说得通的一种
  const byCol = head.cols.map((col) => {
    const lines: Array<{ y: number; h: number; pieces: Piece[] }> = [];
    for (const b of body) {
      if (b.col !== col) continue;
      const line = lines.find((l) => Math.abs(l.y - b.y) < Math.max(l.h, b.p.h) * 0.5);
      if (line) line.pieces.push(b.p);
      else lines.push({ y: b.y, h: b.p.h, pieces: [b.p] });
    }
    return { col, lines: lines.sort((a, b) => a.y - b.y) };
  });
  const ys = anchors.map((a) => a.y);
  const fits = ([0.5, 0, 1] as const).map((align) => {
    const list = byCol.map(({ col, lines }) => ({ col, lines, ...placeLines(lines, ys, align) }));
    return { list, cost: list.reduce((a, x) => a + x.cost, 0) };
  });
  const best = fits.reduce((a, b) => (b.cost < a.cost - 1 ? b : a));
  for (const { col, lines, at } of best.list) {
    rows.forEach((row, i) => {
      const mine = lines.filter((_, n) => at[n] === i);
      if (!mine.length) return;
      row.cells.set(col, mine.flatMap((l) => l.pieces.sort((a, b) => a.cx - b.cx)));
      if (col.key === 'name' && row.nameY === null) {
        row.nameY = (mine[0]!.y + mine.at(-1)!.y) / 2;
        row.name = tidy(row.cells.get(col)!.map((p) => p.text).join(' ')).slice(0, 100);
      }
    });
  }
  mergedNames(rows);
  if (into.list) {
    for (const r of rows) r.group = groups.findLast((g) => g.y < r.y)?.text ?? into.group;
    into.group = groups.at(-1)?.text ?? into.group;
  }
  into.rows.push(...rows);
  return { closed: !!(last || clause || again), rest: sorted.filter((p) => level(p) > endY) };
}

/** 把一列里从上到下的几行文字，分给各种物资。每种拿连续的几行，让每格的中间（或最上、最下）尽量对着这种物资的数字 */
function placeLines(lines: Array<{ y: number; h: number }>, anchors: number[], align: number): { at: number[]; cost: number } {
  const L = lines.length;
  const R = anchors.length;
  const cost = Array.from({ length: R + 1 }, () => new Float64Array(L + 1).fill(Infinity));
  const from = Array.from({ length: R + 1 }, () => new Int32Array(L + 1));
  const size = lines.reduce((a, l) => a + l.h, 0) / (L || 1);
  cost[0]![0] = 0;
  for (let r = 1; r <= R; r++) {
    for (let e = 0; e <= L; e++) {
      for (let b = Math.max(0, e - 15); b <= e; b++) {
        const before = cost[r - 1]![b]!;
        if (before === Infinity) continue;
        // 空着的格子也算一点代价，不然会把几种物资的文字挤进同一格；靠上（下）的格子不会伸到下（上）一种那里
        let c = before + size;
        if (e > b) {
          const [first, last] = [lines[b]!.y, lines[e - 1]!.y];
          if (align === 0 && r < R && last > anchors[r]! - size * 0.5) continue;
          if (align === 1 && r > 1 && first < anchors[r - 2]! + size * 0.5) continue;
          c = before + Math.abs(first + (last - first) * align - anchors[r - 1]!);
        }
        if (c < cost[r]![e]!) {
          cost[r]![e] = c;
          from[r]![e] = b;
        }
      }
    }
  }
  // 最后一种物资下面的文字可能已经不是表格了，可以不要
  let end = L;
  let min = cost[R]![L]!;
  let skipped = 0;
  for (let e = L - 1; e >= 0 && lines[e]!.y > anchors[R - 1]! + lines[e]!.h * 0.5; e--) {
    skipped += lines[e]!.h * 0.7;
    if (cost[R]![e]! + skipped < min) [end, min] = [e, cost[R]![e]! + skipped];
  }
  const at = new Array<number>(L).fill(-1);
  if (min === Infinity) return { at, cost: 1e9 };
  for (let r = R, e = end; r > 0; r--) {
    const b = from[r]![e]!;
    for (let i = b; i < e; i++) at[i] = r - 1;
    e = b;
  }
  return { at, cost: min };
}

/** 几种规格共用一个名称（合并的格子）：名称在这几行的正中间。对不上的留空，不猜 */
function mergedNames(rows: Row[]) {
  for (let s = 0; s < rows.length; ) {
    const n = rows.findIndex((r, i) => i >= s && r.nameY !== null);
    if (n < 0) return;
    const target = 2 * rows[n]!.nameY! - rows[s]!.y;
    let e = s;
    for (let i = s; i < rows.length; i++) if (Math.abs(rows[i]!.y - target) < Math.abs(rows[e]!.y - target)) e = i;
    const step = Math.min(...rows.slice(1).map((r, i) => r.y - rows[i]!.y), Infinity);
    const clean = e >= n && (e === s || Math.abs(rows[e]!.y - target) < step * 0.5) && rows.every((r, i) => i < s || i > e || i === n || r.nameY === null);
    if (clean) for (let i = s; i <= e; i++) rows[i]!.name = rows[n]!.name;
    s = (clean ? e : n) + 1;
  }
}

/**
 * 每一列的文字不一定在表头正下方（表头居中、内容靠左）。先看内容自己排成了哪几竖条，再把竖条和表头对上：
 * 序号列只会是小数字，数量、单价列不会是文字，名称列不会空着。
 */
function locator(head: Header, cells: Piece[]): (p: Piece) => Col {
  // 照片歪了的话，竖线也跟着歪
  const x0 = (p: Piece) => p.cx - p.w / 2 + head.slope * p.cy;
  const x1 = (p: Piece) => p.cx + p.w / 2 + head.slope * p.cy;
  const shift = head.slope * (Number.isFinite(head.y) ? head.y : 0);
  const cols = head.cols;
  const size = median(cells.map((p) => p.h).sort((a, b) => a - b)) || 10;
  const strips: Array<{ x0: number; x1: number; list: Piece[] }> = [];
  for (const p of [...cells].sort((a, b) => x0(a) - x0(b))) {
    const s = strips.at(-1);
    if (s && x0(p) <= s.x1 + size * 0.1) {
      s.x1 = Math.max(s.x1, x1(p));
      s.list.push(p);
    } else strips.push({ x0: x0(p), x1: x1(p), list: [p] });
  }
  const gap = (s: { x0: number; x1: number }, c: Col) => Math.max(0, c.x0 + shift - s.x1, s.x0 - c.x1 - shift) / size;
  // 一条压着两个表头，说明分不开，还是一个字一个字地看
  const clear = strips.filter((s) => cols.filter((c) => gap(s, c) === 0).length < 2);
  const cost = (s: (typeof strips)[number], c: Col) => {
    const share = (f: (t: string) => boolean) => s.list.filter((p) => f(p.text)).length / s.list.length;
    const digits = share((t) => numberIn(t.replace(/[^\d.,]+$/, '')) !== '');
    let extra = 0;
    if (c.key === 'seq') extra = share((t) => /^[\d一二三四五六七八九十]{1,3}[、.．]?$/.test(t)) > 0.5 ? 0 : 8;
    else if (c.key === 'quantity' || c.key === 'price' || c.key === 'amount') extra = digits < 0.5 ? 6 : 0;
    else if (c.key === 'name' || c.key === 'unit') extra = digits > 0.5 ? 6 : 0;
    return gap(s, c) + extra;
  };
  const EMPTY: Partial<Record<Column, number>> = { name: 10, quantity: 3, price: 3, amount: 3 };
  // 从左到右对应，次序不能乱；best[i][j]：前 i 条放进前 j 列
  const n = clear.length;
  const best = Array.from({ length: n + 1 }, () => new Float64Array(cols.length + 1).fill(Infinity));
  const from = Array.from({ length: n + 1 }, () => new Int32Array(cols.length + 1));
  best[0]![0] = 0;
  for (let j = 1; j <= cols.length; j++) {
    for (let i = 0; i <= n; i++) {
      let sum = 0;
      for (let b = i; b >= 0; b--) {
        if (b < i) sum += cost(clear[b]!, cols[j - 1]!) + (i - b > 1 ? 0.5 : 0);
        const used = b < i || strips.some((s) => !clear.includes(s) && gap(s, cols[j - 1]!) === 0);
        const c = best[b]![j - 1]! + sum + (used ? 0 : (EMPTY[cols[j - 1]!.key] ?? 0.5));
        if (c < best[i]![j]!) {
          best[i]![j] = c;
          from[i]![j] = b;
        }
      }
    }
  }
  const map = new Map<(typeof strips)[number], Col>();
  for (let j = cols.length, i = n; j > 0; j--) {
    const b = from[i]![j]!;
    for (let k = b; k < i; k++) map.set(clear[k]!, cols[j - 1]!);
    i = b;
  }
  return (p) => {
    const over = (s: (typeof strips)[number]) => Math.min(s.x1, x1(p)) - Math.max(s.x0, x0(p));
    const s = clear.filter((k) => over(k) > 0).sort((a, b) => over(b) - over(a))[0];
    return (s && map.get(s)) ?? columnAt(head, p);
  };
}

function columnAt(head: Header, p: Piece): Col {
  let best = head.cols[0]!;
  let min = Infinity;
  for (const c of head.cols) {
    // 离哪个表头近就归哪一列；压在表头正下方的距离是 0
    const d = p.cx < c.x0 ? c.x0 - p.cx : p.cx > c.x1 ? p.cx - c.x1 : 0;
    if (d < min) [best, min] = [c, d];
  }
  return best;
}

/** 一格里的数字；挤进来两个数字的，分不清是哪个，留空 */
function numberCell(row: Row, col: Col | undefined, max: number): { value: string; unit: string } {
  const list = (col && row.cells.get(col)) ?? [];
  if (list.length > 1 && list.filter((p) => numberIn(p.text)).length > 1 && !list.slice(1).every((p) => /^[.,，]/.test(p.text))) return { value: '', unit: '' };
  const t = list.map((p) => p.text).join('');
  // "100 片"、"3850元/吨" 写在一格里
  const m = /^([¥￥Y]?[\d,，.\s]+)(元?\/)?([^\d,.\s/元]{1,4})$/.exec(t.trim());
  return m ? { value: numberIn(m[1]!, max), unit: m[3]! } : { value: numberIn(t.replace(/元?\/.*$/, ''), max), unit: '' };
}
/** 表头里带的单位：数量（块）、单价（元/W）、件数 */
function unitOf(col: Col | undefined): string {
  const t = col?.text.normalize('NFKC') ?? '';
  const u = /元\/([^)\s]{1,4})/.exec(t)?.[1] ?? /\(([^)元]{1,4})\)/.exec(t)?.[1] ?? /([件根块支片台])数/.exec(t)?.[1] ?? '';
  return /含税|小写|大写/.test(u) ? '' : u;
}

/** 同类的列有好几个时（块数和瓦数、含税和不含税），用"数量 × 单价 = 金额"对得上的那一组；都对得上就用含税的 */
function finish(s: Section): { items: ContractItem[]; totals: string[] } {
  const of = (k: Column) => s.head.cols.filter((c) => c.key === k);
  const orNone = (k: Column): Array<Col | undefined> => (of(k).length ? of(k) : [undefined]);
  let pick: { q?: Col; p?: Col; a?: Col } = {};
  let top = -1;
  for (const q of [...orNone('quantity'), ...of('length')])
    for (const p of orNone('price'))
      for (const a of orNone('amount')) {
        const good = s.rows.filter((r) => check(numberCell(r, q, 3).value, numberCell(r, p, 6).value, numberCell(r, a, 2).value)).length;
        const score = good * 100 + taxOf(p?.text ?? '') * 4 + taxOf(a?.text ?? '') * 4 + (/数量/.test(q?.text ?? '') ? 1 : 0);
        if (score > top) [top, pick] = [score, { q, p, a }];
      }
  const text = (r: Row, cols: Col[]) => tidy(cols.flatMap((c) => r.cells.get(c) ?? []).map((p) => p.text).join(' '));
  const items = s.rows.flatMap((r) => toItem(r, pick, of('quantity').filter((c) => c !== pick.q), text, of).map((i) => (s.list ? { ...i, group: r.group } : i)));
  const totals = s.totals.flatMap((row) => {
    const n = row.map(({ p, col }) => (col === pick.a ? numberIn(p.text.replace(/^.*?(小写|合计|总计|总价)[^\d¥￥]*/, ''), 2) : '')).filter(Boolean);
    return n.slice(-1);
  });
  return { items, totals };
}

/** 中文之间因为折行、排版多出来的空格去掉 */
const tidy = (s: string) => cleanText(s).replace(/(?<=[\u4e00-\u9fa5（）]) (?=[\u4e00-\u9fa5（）])/g, '');

/** 直径符号 φ 常被认成小写的 p：p21×2.5 → φ21×2.5 */
const OCR_PHI = /(?<![A-Za-z0-9])p(?=\d+(\.\d+)?\s*[x×*])/g;

function toItem(r: Row, pick: { q?: Col; p?: Col; a?: Col }, others: Col[], text: (r: Row, cols: Col[]) => string, of: (k: Column) => Col[]): ContractItem[] {
  const { name } = r;
  if (TOTAL_ROW.test(name)) return [];
  const q = numberCell(r, pick.q, 3);
  const p = numberCell(r, pick.p, 6);
  const amount = numberCell(r, pick.a, 2).value;
  const unitPrice = p.value;
  let quantity = q.value;
  if (!quantity && !unitPrice && !amount) return [];
  // 名称没读出来的，数量和价钱都有才算一种，免得把别的数字当成物资
  if (!name && !(quantity && (unitPrice || amount))) return [];
  let unit = normalizeUnit(text(r, of('unit')).replace(/\s/g, '') || q.unit || unitOf(pick.q));
  // 同样的型材长度不同，价钱也不同，要写进规格里才分得开
  const long = of('length').filter((c) => c !== pick.q).map((c) => ({ n: numberCell(r, c, 3), c }))[0];
  const length = long?.n.value ? `长${long.n.value}${long.n.unit || unitOf(long.c)}` : '';
  const spec = [text(r, of('spec')) || text(r, of('detail')), length, text(r, of('grade'))].filter(Boolean).join(' ').replace(OCR_PHI, 'φ').replace(/°℃/g, '℃').replace(/(?<=\d)\. (?=\d)/g, '.').slice(0, 150);
  let matches = check(quantity, unitPrice, amount);

  let pieces: ContractItem['pieces'] = null;
  for (const c of others) {
    const n = numberCell(r, c, 3);
    if (n.value) pieces ??= { quantity: n.value, unit: normalizeUnit(n.unit || unitOf(c)) };
  }
  if (pieces) {
    // 单位那一列写的可能是件数的单位（块），计价按表头写的（元/W）
    const by = normalizeUnit(p.unit || unitOf(pick.p) || unitOf(pick.q));
    if (by && by !== unit) {
      pieces.unit ||= unit;
      unit = by;
    }
  } else if (matches === false) {
    // 组件：数量写块、单价写每瓦。每块多少瓦在规格里，乘上去和金额正好一样才算
    const watts = [...`${name} ${spec} ${text(r, of('detail'))}`.matchAll(/(\d{3})\s*W/gi)].map((m) => m[1]!);
    for (const w of new Set(watts)) {
      const all = fromScaled(toScaled(quantity, 3)! * BigInt(w), 3);
      if (!check(all, unitPrice, amount)) continue;
      pieces = { quantity, unit: unit === 'W' ? '' : unit };
      [quantity, unit, matches] = [all, 'W', true];
      break;
    }
  }
  return [{ name, spec, unit: unit.slice(0, 10), quantity, unitPrice, amount, matches, pieces }];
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
  return { name, ...contactOf(pages, role, name) };
}

/** "电　话：139…"被认成"电""话：139…"两块的，接起来 */
function joinLabels(pieces: Piece[]): Piece[] {
  const used = new Set<Piece>();
  const out = pieces.map((a) => {
    if (a.text.length > 2) return a;
    const b = pieces.find((p) => p !== a && p.cx > a.cx && Math.abs(p.cy - a.cy) < Math.max(a.h, p.h) * 0.6 && p.cx - p.w / 2 - (a.cx + a.w / 2) < a.h * 2 && /^(联系人|代理人|电话|手机)[:：]/.test(a.text + p.text));
    if (!b) return a;
    used.add(b);
    const x0 = a.cx - a.w / 2;
    const x1 = b.cx + b.w / 2;
    return { text: a.text + b.text, cx: (x0 + x1) / 2, cy: b.cy, w: x1 - x0, h: b.h };
  });
  return out.filter((p) => !used.has(p));
}

/** 联系人和电话：只认落款里供应商那一边的 */
function contactOf(pages: Page[], role: RegExp, name: string): { contact: string; phone: string } {
  const found: Array<{ contact: string; phone: string }> = [];
  const plain = (t: string) => t.normalize('NFKC').replace(/\s/g, '');
  for (const raw of pages) {
    const page = { ...raw, pieces: joinLabels(raw.pieces) };
    let contact = '';
    let phone = '';
    const labels = page.pieces.flatMap((p) => {
      // 公章把"乙方"盖住时，看公司名称是哪一家的
      if (plain(p.text).includes(plain(name))) return [{ mine: true, x: p.cx - p.w / 2, y: p.cy }];
      const mine = role.test(p.text.slice(0, 8)) && /[:：]/.test(p.text);
      const theirs = !mine && (SELLER.test(p.text.slice(0, 8)) || BUYER.test(p.text.slice(0, 8))) && /[:：]/.test(p.text);
      return mine || theirs ? [{ mine, x: p.cx - p.w / 2, y: p.cy }] : [];
    });
    // 供应商自己的报价单：整页只有供应商一家，上面的联系人就是他们的
    const words = page.pieces.map((p) => plain(p.text)).join('\n');
    const letterhead = words.includes(plain(name)) && !US.test(words);
    for (const p of page.pieces) {
      const m = /^(联\s*系\s*人|委\s*托\s*代\s*理\s*人|代\s*理\s*人|电\s*话|联\s*系\s*电\s*话|联\s*系\s*方\s*式|手\s*机)(?:[^:：]{0,6}[:：]|(?=[\u4e00-\u9fa5]{2,3}$|\s*[01]\d))\s*(.*)$/.exec(p.text);
      if (!m) continue;
      const x = p.cx - p.w / 2;
      const owner = labels.filter((l) => l.y < p.cy + p.h * 0.5 && Math.abs(l.x - x) < page.width * 0.15).sort((a, b) => b.y - a.y)[0];
      if (!owner?.mine && !letterhead) continue;
      const value = cleanText(m[2] || rightOf(page, p));
      const tel = /(?<!\d)(1[3-9]\d{9}|0\d{2,3}-?\d{7,8})(?!\d)/.exec(value.replace(/(?<=\d)\s(?=\d)/g, ''));
      if (tel) phone ||= tel[1]!;
      if (/人/.test(m[1]!)) {
        const who = /^[\u4e00-\u9fa5·]{2,6}/.exec(value.replace(/(?<=[\u4e00-\u9fa5]) (?=[\u4e00-\u9fa5])/g, ''))?.[0] ?? '';
        if (!/电话|签字|盖章|签章/.test(who)) contact ||= who;
      }
    }
    found.push({ contact, phone });
  }
  // 人和电话都有的那一页最可靠
  const both = found.find((f) => f.contact && f.phone);
  return both ?? { contact: found.find((f) => f.contact)?.contact ?? '', phone: found.find((f) => f.phone)?.phone ?? '' };
}

// ---------- 汇总 ----------

const sumOf = (list: ContractItem[]) =>
  list.reduce((a, i) => a + (i.amount ? toScaled(i.amount, 2)! : i.quantity && i.unitPrice ? (toScaled(i.quantity, 6)! * toScaled(i.unitPrice, 6)! + 5n * 10n ** 9n) / 10n ** 10n : 0n), 0n);

/** 合同正文一张汇总表、后面附几张明细表：汇总里的一行就是一张明细的合计，只留明细，不然算两遍 */
function dropSummary(tables: Array<{ items: ContractItem[]; total: string }>, total: string): ContractItem[] {
  const every = tables.flatMap((t) => t.items);
  if (!total || tables.length < 2) return every;
  const drop = new Set<ContractItem>();
  for (const detail of tables) {
    if (!Number(detail.total)) continue;
    const row = tables.filter((t) => t !== detail).flatMap((t) => t.items).find((i) => !drop.has(i) && Number(i.amount) === Number(detail.total) && !detail.items.some((d) => drop.has(d)));
    if (row) drop.add(row);
  }
  const rest = every.filter((i) => !drop.has(i));
  // 去掉以后更接近合同总价，才说明真是重复的
  const off = (list: ContractItem[]) => {
    const d = sumOf(list) - toScaled(total, 2)!;
    return d < 0n ? -d : d;
  };
  return off(rest) < off(every) ? rest : every;
}

export function parseContract(pages: Page[]): Contract {
  const tables = readTable(pages);
  const lines = pages.flatMap((p) => p.pieces.map((x) => x.text));

  const words = lines.map((t) => CHINESE_MONEY.exec(t.replace(/\s/g, ''))?.[0]).filter((t): t is string => !!t);
  const inWords = words.map(chineseMoney).filter(Boolean).sort((a, b) => Number(b) - Number(a))[0] ?? '';
  // 有好几张表时：大写的总金额对得上其中一个或者全部相加，就用它；没写总金额的，把各表相加
  const totals = tables.map((t) => t.total).filter(Boolean);
  const together = totals.reduce((a, t) => a + toScaled(t, 2)!, 0n);
  const total = totals.length > 1 ? (inWords && (totals.includes(inWords) || toScaled(inWords, 2) === together) ? inWords : fromScaled(together, 2)) : (totals[0] ?? inWords);
  const rows = dropSummary(tables, total);
  const isFreight = (i: ContractItem) => /^(运费|运输费|运杂费|物流费)/.test(i.name) && i.amount !== '';
  const freight = rows.filter(isFreight).reduce((a, i) => a + toScaled(i.amount, 2)!, 0n);
  const all = rows.filter((i) => !isFreight(i));
  const same = (a: string, b: string) => toScaled(a, 2) === toScaled(b, 2);
  let totalMatches: boolean | null = null;
  let discount = '';
  if (total && all.length && all.every((i) => i.amount || (i.quantity && i.unitPrice))) {
    const sum = sumOf(all) + freight;
    const over = sum - toScaled(total, 2)!;
    totalMatches = over === 0n;
    // 差额当成优惠要很确定：合同提到优惠，每一行自己都对得上，大小写金额也一样。不然可能是读错了数字
    const sure = all.every((i) => i.matches !== false) && (!inWords || same(total, inWords));
    if (sure && over > 0n && over * 5n < sum && /优惠|折后|抹零/.test(lines.join('\n'))) {
      discount = fromScaled(over, 2);
      totalMatches = true;
    }
  }
  // 大写和小写不一样，说明有一个读错了
  if (total && inWords && !same(total, inWords)) totalMatches = false;

  const text = lines.join('\n');
  const freightLines = [...text.matchAll(/[^。；;\n]*运\s*(?:输\s*|杂\s*)?费[^。；;\n]*/g)].map((m) => m[0].trim()).filter((t) => t.length > 5);
  // 写明谁出运费的那句最有用
  const freightNote = freightLines.find((t) => /承担|负担|自理|支付/.test(t)) ?? freightLines[0] ?? '';
  const day = /(?:交货|到货|供货|发货|送货)(?:日期|时间|期限|期)?[^。；;\n\d]{0,10}(20\d{2})\s*[年.\-/]\s*(\d{1,2})\s*[月.\-/]\s*(\d{1,2})/.exec(text);
  const on = day ? `${day[1]}-${day[2]!.padStart(2, '0')}-${day[3]!.padStart(2, '0')}` : null;
  const real = on !== null && !Number.isNaN(Date.parse(on)) && new Date(on).toISOString().startsWith(on);
  return {
    supplier: findSupplier(pages),
    items: all.slice(0, 100),
    total,
    totalMatches,
    freightNote: cleanText(freightNote).replace(/^第?[一二三四五六七八九十]+[，,、.．条]\s*/, '').slice(0, 100),
    freight: freight ? fromScaled(freight, 2) : '',
    discount,
    expectedOn: real && on >= todayCN() ? on : null,
  };
}

// ---------- 项目材料清单 ----------

/** 同时有"计算量"和"采购量"时用采购量：已经加了损耗和备用（D40） */
const BUY = /^(采购|购买|订货|下单|备货|领用)(数?量|数)([(（].*[)）])?$/;
const CALC = /^(计算|理论|净|设计|图纸|统计|实际|需求|需用|工程|用|损耗)(数?量|数)([(（].*[)）])?$/;

/** 去掉最上面和最下面的页眉页脚、页码：一行里只有一两段字的才算，表格的行至少有名称、单位、数量 */
function withoutMargins(page: Page): Piece[] {
  const h = page.height;
  if (!h) return page.pieces;
  const inMargin = page.pieces.filter((p) => p.cy > h * 0.95 || p.cy < h * 0.05);
  const drop = new Set(
    inMargin.filter((p) => {
      const line = page.pieces.filter((x) => Math.abs(x.cy - p.cy) < p.h * 0.7);
      return line.length <= 2 || (line.length === 3 && !line.some((x) => numberIn(x.text)));
    }),
  );
  return page.pieces.filter((p) => !drop.has(p));
}

/** 列很窄时表头折成两行（"采购／量"），接回来才认得是哪一列 */
function joinQuantityHeads(pieces: Piece[]): Piece[] {
  const used = new Set<Piece>();
  const out = pieces.map((a) => {
    if (a.text.length > 3) return a;
    const b = pieces.find((p) => /^(数?量|数)([(（].*[)）])?$/.test(p.text) && p.cy - a.cy > a.h * 0.6 && p.cy - a.cy < a.h * 2 && Math.abs(p.cx - a.cx) < Math.max(a.w, p.w) * 0.5);
    if (!b || !(BUY.test(a.text + b.text) || CALC.test(a.text + b.text))) return a;
    used.add(b);
    return { text: a.text + b.text, cx: (a.cx + b.cx) / 2, cy: (a.cy + b.cy) / 2, w: Math.max(a.w, b.w), h: a.h };
  });
  return out.filter((p) => !used.has(p));
}

/** 扫描件里 "二、" 和后面的 "电缆和接头" 常被认成两块，接起来才知道是分组标题 */
function joinGroups(pieces: Piece[]): Piece[] {
  const used = new Set<Piece>();
  const out = pieces.map((a) => {
    if (!/^[(（]?[一二三四五六七八九十]+[)）、.．]+$/.test(a.text.trim())) return a;
    const right = (p: Piece) => p.cx - p.w / 2 - (a.cx + a.w / 2);
    const b = pieces.find((p) => p !== a && Math.abs(p.cy - a.cy) < a.h * 0.5 && right(p) > -a.h * 0.5 && right(p) < a.h * 2.5);
    if (!b) return a;
    used.add(b);
    const [x0, x1] = [a.cx - a.w / 2, b.cx + b.w / 2];
    return { text: a.text.trim() + b.text, cx: (x0 + x1) / 2, cy: (a.cy + b.cy) / 2, w: x1 - x0, h: Math.max(a.h, b.h) };
  });
  return out.filter((p) => !used.has(p));
}

/** 清单和合同的表格读法一样，只是表头的叫法不同、没有价钱 */
export function parseList(pages: Page[]): MaterialList {
  const sheets = pages.map((p) => ({ ...p, pieces: joinGroups(joinQuantityHeads(withoutMargins(p))) }));
  const heads = sheets.flatMap((p) => p.pieces.flatMap((x) => x.text.split(/\s+/)));
  const buy = heads.some((t) => BUY.test(t));
  const rename = (t: string) => {
    if (BUY.test(t)) return '数量';
    // 只有计算量这一列时，它就是数量
    if (CALC.test(t)) return buy ? '备注' : '数量';
    return /^(依据|怎么算的|计算式|计算过程|计算方法|来源)$/.test(t) ? '备注' : t;
  };
  const renamed = sheets.map((p) => ({ ...p, pieces: p.pieces.map((x) => ({ ...x, text: x.text.split(/(\s+)/).map(rename).join('') })) }));
  const items = readTable(renamed, true).flatMap((t) => t.items);
  return { items: items.slice(0, 300).map((i) => ({ group: i.group ?? '', name: i.name, spec: i.spec.replace(/(?<=[，、；。]) /g, ''), unit: i.pieces ? i.pieces.unit || i.unit : i.unit, quantity: i.pieces ? i.pieces.quantity : i.quantity })) };
}
