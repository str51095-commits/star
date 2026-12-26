import type { OrderContent } from './types';

/** 填单时每改一下就存在手机上，没网、关掉网页都不会丢；有网时再传到服务器 */
export interface MaterialInfo {
  id: number;
  name: string;
  spec: string;
  priceUnit: string;
  stockUnit: string;
  unitsPerStock: string;
  /** 选的时候仓库还有多少 */
  stock?: string;
}
export interface LocalDraft {
  userId: number;
  clientKey: string;
  id: number | null;
  rev: number;
  content: OrderContent;
  /** 没网时也能显示名称 */
  project: { id: number; name: string } | null;
  supplier: { id: number; name: string; status: string } | null;
  materials: MaterialInfo[];
  savedAt: number;
}

const PREFIX = 'xh-draft-';
const keyOf = (d: { id: number | null }, userId: number) => `${PREFIX}${userId}-${d.id ?? 'new'}`;

export function loadLocal(userId: number, id: number | null): LocalDraft | null {
  try {
    const d = JSON.parse(localStorage.getItem(keyOf({ id }, userId)) ?? 'null') as LocalDraft | null;
    // 更新前存在手机上的草稿没有"优惠"
    return d && d.userId === userId && d.content ? { ...d, content: { ...d.content, discount: d.content.discount ?? '0' } } : null;
  } catch {
    return null;
  }
}
export function saveLocal(d: LocalDraft): boolean {
  try {
    localStorage.setItem(keyOf(d, d.userId), JSON.stringify(d));
    return true;
  } catch {
    return false;
  }
}
export function clearLocal(userId: number, id: number | null) {
  try {
    localStorage.removeItem(keyOf({ id }, userId));
  } catch {
    // 有的浏览器禁用了存储，不影响使用
  }
}

export function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
