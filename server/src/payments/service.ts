import type { Selectable } from 'kysely';
import { hasRole } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { SupplierBankAccountsTable } from '../db/schema.js';
import type { SecretBox } from '../lib/secretbox.js';
import { supplierKey } from '../lib/text.js';
import type { Conn } from '../materials/service.js';
import { canViewAll, yuan, type OrderHead } from '../orders/service.js';

export const RECEIPT_FILE = 'payment_receipt';

type Account = Selectable<SupplierBankAccountsTable>;
export interface AccountInput {
  holder: string;
  bank: string;
  account: string;
}

export const contextOf = (supplierId: number) => `supplier:${supplierId}`;
/** 完整账号只有财务、总经理和管理员能看到；回单上也有完整账号，同样处理 */
export const canSeeAccount = (auth: AuthInfo) => hasRole(auth, 'finance', 'admin');
const same = (a: string, b: string) => supplierKey(a) === supplierKey(b);
export const sameNumber = (a: string | null, b: string) => a !== null && a.replaceAll('-', '') === b.replaceAll('-', '');

/** 给人看的账户：看不了完整账号的只给后 4 位 */
function accountView(auth: AuthInfo, box: SecretBox, a: Pick<Account, 'supplier_id' | 'holder' | 'bank' | 'account_enc' | 'account_tail'>) {
  const full = canSeeAccount(auth);
  return { holder: a.holder, bank: a.bank, tail: a.account_tail, account: full ? box.open(a.account_enc, contextOf(a.supplier_id)) : null, full };
}

/** 上次给这家供应商付款用的账户（登记错、已作废的不算） */
export async function lastAccount(db: Conn, supplierId: number) {
  return db
    .selectFrom('payments as p')
    .innerJoin('supplier_bank_accounts as a', 'a.id', 'p.account_id')
    .selectAll('a')
    .select('p.paid_on')
    .where('a.supplier_id', '=', supplierId)
    .where('p.voided_at', 'is', null)
    .orderBy('p.id', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export interface PayWarning {
  code: 'account_changed' | 'holder_mismatch';
  text: string;
}
/** 账户和上次不同，或户名和供应商名称不一致：提醒先打电话核实，只提醒不拦截 */
export function payWarnings(input: AccountInput, supplierName: string, last: (AccountInput & { tail: string }) | null): PayWarning[] {
  const out: PayWarning[] = [];
  if (last) {
    const diff = [
      !same(input.holder, last.holder) && '户名',
      !same(input.bank, last.bank) && '开户行',
      !sameNumber(last.account || null, input.account) && '账号',
    ].filter(Boolean);
    if (diff.length) out.push({ code: 'account_changed', text: `${diff.join('、')}和上次付款时不一样。上次是：${last.holder}，${last.bank}，尾号 ${last.tail}。` });
  }
  if (!same(input.holder, supplierName)) out.push({ code: 'holder_mismatch', text: `户名"${input.holder}"和供应商名称"${supplierName}"不一致。` });
  return out;
}

/** 同一个账户只存一条；有任何一项不同就另存一条，旧的不改 */
export async function saveAccount(trx: Conn, box: SecretBox, supplierId: number, input: AccountInput, userId: number): Promise<number> {
  const rows = await trx.selectFrom('supplier_bank_accounts').selectAll().where('supplier_id', '=', supplierId).where('voided_at', 'is', null).execute();
  const found = rows.find((a) => a.holder === input.holder && a.bank === input.bank && box.open(a.account_enc, contextOf(supplierId)) === input.account);
  if (found) return found.id;
  const r = await trx
    .insertInto('supplier_bank_accounts')
    .values({
      supplier_id: supplierId,
      holder: input.holder,
      bank: input.bank,
      account_enc: box.seal(input.account, contextOf(supplierId)),
      account_tail: input.account.slice(-4),
      created_by: userId,
    })
    .executeTakeFirstOrThrow();
  return Number(r.insertId);
}

/** 单据详情里的付款信息。仓管看不到收款账户（B2）。 */
export async function paymentOf(db: Conn, auth: AuthInfo, box: SecretBox, o: OrderHead & { id: number }) {
  const p = await db
    .selectFrom('payments as p')
    .innerJoin('supplier_bank_accounts as a', 'a.id', 'p.account_id')
    .innerJoin('users as u', 'u.id', 'p.created_by')
    .selectAll('a')
    .select(['p.id as payment_id', 'p.amount', 'p.paid_on', 'p.created_at as registered_at', 'u.name as by'])
    .where('p.order_id', '=', o.id)
    .where('p.voided_at', 'is', null)
    .executeTakeFirst();
  if (!p) return null;
  const files = await db
    .selectFrom('attachments')
    .select(['id', 'file_name', 'mime', 'size'])
    .where('owner_type', '=', RECEIPT_FILE)
    .where('owner_id', '=', p.payment_id)
    .where('voided_at', 'is', null)
    .orderBy('id')
    .execute();
  const related = canViewAll(auth) || o.created_by === auth.userId || o.submitted_by === auth.userId;
  return {
    amount: yuan(p.amount),
    paidOn: p.paid_on,
    by: p.by,
    at: p.registered_at,
    account: related ? accountView(auth, box, p) : null,
    receiptCount: files.length,
    receipts: canSeeAccount(auth) ? files.map((f) => ({ id: f.id, name: f.file_name, mime: f.mime, size: f.size })) : null,
  };
}

/** 供应商页面里的收款账户：付过款的，最近用的在前 */
export async function supplierAccounts(db: Conn, auth: AuthInfo, box: SecretBox, supplierId: number) {
  const rows = await db
    .selectFrom('payments as p')
    .innerJoin('supplier_bank_accounts as a', 'a.id', 'p.account_id')
    .select(['a.id', 'a.supplier_id', 'a.holder', 'a.bank', 'a.account_enc', 'a.account_tail'])
    .select((eb) => [eb.fn.max('p.paid_on').as('last_paid'), eb.fn.max('p.id').as('last_id')])
    .where('a.supplier_id', '=', supplierId)
    .where('p.voided_at', 'is', null)
    .groupBy('a.id')
    .orderBy('last_id', 'desc')
    .execute();
  return rows.map((a) => ({ id: a.id, ...accountView(auth, box, a), lastPaidOn: a.last_paid }));
}
