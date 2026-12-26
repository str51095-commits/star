import { sql } from 'kysely';
import type { AuthInfo } from '../auth/session.js';
import type { DB } from '../db/index.js';
import type { ExpenseStatus, OrderStatus } from '../db/schema.js';
import { EXPENSE_LABELS } from '../expenses/service.js';
import { ORDER_STATUS_LABELS, UNRECEIVED, yuan } from '../orders/service.js';
import { isAwaiting } from '../receiving/service.js';

export interface Unfinished {
  userId: number;
  title: string;
  detail: string;
  link: string;
}

/** 要提交人自己办的：别人（审批、财务）正在办的不算，办完轮到他时会自动出现 */
const ORDERS: OrderStatus[] = ['rejected', 'revising', ...UNRECEIVED, 'to_invoice'];
const EXPENSES: ExpenseStatus[] = ['rejected', 'to_settle'];

/** 这些员工手上没办完的事。停用前给管理员看；停用以后由总经理和管理员接手。 */
export async function unfinishedOf(db: DB, userIds: number[]): Promise<Unfinished[]> {
  if (!userIds.length) return [];
  const [orders, expenses, projects] = await Promise.all([
    db
      .selectFrom('purchase_orders as o')
      .select(['o.created_by', 'o.order_no', 'o.summary', 'o.status', sql<number>`${isAwaiting}`.as('awaiting')])
      .where('o.created_by', 'in', userIds)
      .where('o.status', 'in', ORDERS)
      .where('o.deleted_at', 'is', null)
      .orderBy('o.id')
      .execute(),
    db
      .selectFrom('expenses')
      .select(['id', 'created_by', 'doc_no', 'type', 'status', 'amount', 'actual_amount'])
      .where('created_by', 'in', userIds)
      // 花剩的钱还没退回来的也要追
      .where((eb) => eb.or([eb('status', 'in', EXPENSES), eb.and([eb('status', '=', 'to_balance'), eb('actual_amount', '<', eb.ref('amount'))])]))
      .orderBy('id')
      .execute(),
    db.selectFrom('projects').select(['id', 'name', 'manager_id']).where('manager_id', 'in', userIds).where('status', '=', 'active').orderBy('id').execute(),
  ]);
  const what = (o: (typeof orders)[number]) => {
    if (o.status === 'rejected') return '被驳回，要改了重新提交或者作废';
    if (o.status === 'revising') return '撤回修改了，还没重新提交';
    if (o.status === 'to_invoice') return '发票还没传';
    return o.awaiting ? '货还没到齐，等验收' : '到货异常还没处理完';
  };
  return [
    ...orders.map((o) => ({ userId: o.created_by, title: `采购单：${o.summary}`, detail: `${what(o)} · ${o.order_no}（${ORDER_STATUS_LABELS[o.status]}）`, link: `/o/${o.order_no}` })),
    ...expenses.map((e) => ({
      userId: e.created_by,
      title: `${EXPENSE_LABELS[e.type]} ${yuan(e.amount)} 元`,
      detail: `${e.status === 'to_settle' ? '钱拿走了，还没报销' : e.status === 'to_balance' ? `还要退回 ${yuan(e.amount - e.actual_amount!)} 元` : '被驳回，还没处理'} · ${e.doc_no}`,
      link: `/expenses/${e.id}`,
    })),
    ...projects.map((p) => ({ userId: p.manager_id!, title: `项目：${p.name}`, detail: '他是项目经理，要换人', link: `/projects/${p.id}` })),
  ];
}

/** 首页待办：停用的员工留下的事，每人一条 */
export async function takeoverTodos(db: DB, auth: AuthInfo) {
  const left = await unfinishedOf(db, auth.takeover);
  if (!left.length) return [];
  const names = await db.selectFrom('users').select(['id', 'name']).where('id', 'in', [...new Set(left.map((x) => x.userId))]).orderBy('id').execute();
  return names.map((u) => {
    const mine = left.filter((x) => x.userId === u.id);
    return { key: `takeover_${u.id}`, title: `${u.name}已停用，还有 ${mine.length} 件事没办完`, detail: '点进去接着办', link: `/admin/users/${u.id}`, level: 'warn' as const };
  });
}
