import { hasRole, owns } from '../auth/guards.js';
import type { AuthInfo } from '../auth/session.js';
import type { ExpenseStatus, ExpenseType } from '../db/schema.js';

export const EXPENSE_LABELS: Record<ExpenseType, string> = { advance: '预支', reimburse: '垫付', entertain: '应酬' };
/** 发票、收据等票据，申请人传 */
export const EXPENSE_FILE = 'expense_file';
/** 付款回单，财务传 */
export const EXPENSE_RECEIPT = 'expense_receipt';

interface Head {
  created_by: number;
  type: ExpenseType;
  status: ExpenseStatus;
  amount: number;
  actual_amount: number | null;
}

/** 除了自己，只有总经理、管理员和要付钱的财务能看。采购员、仓管看不到。 */
export const canViewExpense = (auth: AuthInfo, e: { created_by: number }) => e.created_by === auth.userId || canViewAllExpenses(auth);
export const canViewAllExpenses = (auth: AuthInfo) => hasRole(auth, 'gm', 'finance');

export function statusLabel(e: Head): string {
  if (e.status === 'to_balance') return e.actual_amount! < e.amount ? '待退回多余的钱' : '待补付';
  return (
    { pending: '待审批', rejected: '已驳回', to_pay: '待付款', to_settle: '待报销', settling: '报销待审批', done: '已完成', voided: '已作废' } as const
  )[e.status];
}

export function expenseCan(auth: AuthInfo, e: Head) {
  const self = e.created_by === auth.userId;
  /** 申请人停用以后，总经理和管理员替他报销 */
  const mine = owns(auth, e.created_by);
  const top = hasRole(auth, 'gm');
  const finance = hasRole(auth, 'finance');
  return {
    /** 批准之前都能改，改了要重新审批 */
    edit: self && (e.status === 'pending' || e.status === 'rejected'),
    /** 花完了来报实际金额；批准之前能改 */
    settle: mine && (e.status === 'to_settle' || e.status === 'settling'),
    files: mine && ['pending', 'rejected', 'to_settle', 'settling'].includes(e.status),
    /** 总经理和管理员可以批自己的，和采购单一样 */
    approve: top && (e.status === 'pending' || e.status === 'settling'),
    pay: finance && (e.status === 'to_pay' || e.status === 'to_balance'),
    /** 登记错了：还没往下走的时候可以作废重来 */
    voidPayment: finance && (e.status === 'to_settle' || e.status === 'done'),
    receipts: finance && ['to_settle', 'settling', 'to_balance', 'done'].includes(e.status),
    /** 付款以前能作废 */
    void: (mine || top) && ['pending', 'rejected', 'to_pay'].includes(e.status),
  };
}
