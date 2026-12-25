import { pinyin } from 'pinyin-pro';

/** 全角变半角、合并连续空格、去掉首尾空格和看不见的字符 */
export function cleanText(input: string): string {
  return input
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 物资查重和搜索用的写法：忽略空格、大小写、全角半角；
 * "3×95""3*95""3X95"当成一样，"95mm²"和"95mm2"当成一样。
 */
export function materialKey(input: string): string {
  return cleanText(input)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s/g, '')
    .replace(/[×✕✖*＊]/g, 'x')
    .replace(/[‐‑–—−﹣]/g, '-');
}

/** 供应商查重用的写法：忽略空格，全角括号和半角括号当成一样（D17） */
export function supplierKey(input: string): string {
  return cleanText(input).normalize('NFKC').toLowerCase().replace(/\s/g, '').replace(/[〔［【\[]/g, '(').replace(/[〕］】\]]/g, ')');
}

/** 拼音首字母："电力电缆" → "dldl"，字母和数字原样保留 */
export function initials(input: string): string {
  const s = materialKey(input);
  if (!s) return '';
  return pinyin(s, { pattern: 'first', toneType: 'none', type: 'array', nonZh: 'consecutive' })
    .join('')
    .toLowerCase()
    .replace(/\s/g, '');
}

/** 把几段文字和它们的拼音首字母拼成搜索用的一长串 */
export function searchText(parts: string[]): string {
  const set = new Set<string>();
  for (const p of parts) {
    const k = materialKey(p);
    if (!k) continue;
    set.add(k);
    set.add(initials(p));
  }
  return [...set].join('|');
}

/** 搜索框里的文字拆成几个词，每个词变成 SQL LIKE 的样式（已处理 % 和 _） */
export function searchPatterns(q: string): string[] {
  return cleanText(q)
    .split(' ')
    .slice(0, 6)
    .map(materialKey)
    .filter(Boolean)
    .map((t) => `%${t.slice(0, 60).replace(/[\\%_]/g, (c) => '\\' + c)}%`);
}

const UNIT_ALIASES: Record<string, string> = {
  w: 'W',
  瓦: 'W',
  瓦特: 'W',
  kw: 'kW',
  千瓦: 'kW',
  mw: 'MW',
  兆瓦: 'MW',
  m: '米',
  公尺: '米',
  km: '千米',
  公里: '千米',
  kg: '千克',
  公斤: '千克',
  t: '吨',
  'm2': '平方米',
  平方: '平方米',
  平米: '平方米',
  'm3': '立方米',
  立方: '立方米',
};

/** 统一单位写法："元/w""瓦"都变成 "W"，"m"变成"米" */
export function normalizeUnit(input: string): string {
  const u = cleanText(input).normalize('NFKC').replace(/\s/g, '').replace(/^元\/?(?=.)/, '').replace(/^\//, '');
  return UNIT_ALIASES[u.toLowerCase()] ?? u;
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** MySQL 唯一索引冲突 */
export function isDuplicate(err: unknown): boolean {
  return (err as { code?: string })?.code === 'ER_DUP_ENTRY';
}
