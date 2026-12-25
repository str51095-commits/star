import type { Kysely, Transaction } from 'kysely';
import type { Database, SupplierStatus } from '../db/schema.js';
import { searchText, supplierKey } from '../lib/text.js';

export const SUPPLIER_STATUS_LABELS: Record<SupplierStatus, string> = {
  new: '新供应商',
  normal: '正常',
  paused: '暂停',
  blacklisted: '黑名单',
};

export interface SupplierInput {
  name: string;
  creditCode: string | null;
  contact: string | null;
  phone: string | null;
  address: string | null;
  mainProducts: string | null;
  invoiceInfo: string | null;
}

export function normalizeCreditCode(v: string): string {
  return v.normalize('NFKC').replace(/[\s-]/g, '').toUpperCase();
}

/** 统一社会信用代码：18 位，数字和大写字母（不含 I、O、S、V、Z） */
export function isCreditCode(v: string): boolean {
  return /^[0-9A-HJ-NPQRTUWXY]{18}$/.test(v);
}

export function isPhoneLike(v: string): boolean {
  return /^[\d\s\-+()（）转,，、/;；]{5,50}$/.test(v) && (v.match(/\d/g)?.length ?? 0) >= 5;
}

/**
 * 供应商档案所有员工都能看，银行账号不能写在里面（收款账户由财务付款时填，单独加密保存）。
 * 连续 12 位以上的数字当成账号；统一社会信用代码（纳税人识别号）除外。
 */
export function looksLikeBankAccount(v: string, creditCode: string | null = null): boolean {
  const s = v.normalize('NFKC').replace(/(?<=\d)[ \-]+(?=\d)/g, '');
  for (const m of s.match(/(?<![0-9A-Za-z])\d{12,}(?![0-9A-Za-z])/g) ?? []) {
    if (m === creditCode || /^9[1-3]\d{16}$/.test(m)) continue;
    return true;
  }
  return false;
}
export const BANK_ACCOUNT_MESSAGE = '里好像有银行账号。供应商档案所有员工都能看到，请去掉账号；收款账户由财务付款时填写';

export function supplierValues(s: SupplierInput) {
  return {
    name: s.name,
    name_key: supplierKey(s.name),
    credit_code: s.creditCode,
    contact: s.contact,
    phone: s.phone,
    address: s.address,
    main_products: s.mainProducts,
    invoice_info: s.invoiceInfo,
    search_text: searchText([s.name, s.mainProducts ?? '']),
  };
}

export async function insertSupplier(
  db: Kysely<Database> | Transaction<Database>,
  s: SupplierInput,
  userId: number,
  opts: { approved?: boolean } = {},
): Promise<number> {
  const r = await db
    .insertInto('suppliers')
    .values({
      ...supplierValues(s),
      status: opts.approved ? 'normal' : 'new',
      approved_at: opts.approved ? new Date() : null,
      created_by: userId,
    })
    .executeTakeFirstOrThrow();
  return Number(r.insertId);
}
