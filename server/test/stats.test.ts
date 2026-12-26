import { randomBytes } from 'node:crypto';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { percent } from '../src/stats/service.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

const PDF = Buffer.from('%PDF-1.4 receipt 12345');
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(40)]);
const stored = new Map<string, Buffer>();
const storage: FileStorage = {
  async put(k, b) {
    stored.set(k, b);
  },
  async get(k) {
    return stored.get(k)!;
  },
};

let ctx: Ctx;
let admin: Client, buyer: Client, gm: Client, finance: Client, staff: Client, warehouse: Client;
let pa = 0, pb = 0, s1 = 0, s2 = 0, cable = 0, gift = 0, seq = 0;
const today = todayCN();
const NAME1 = '宁夏某某电缆有限公司';
const NAME2 = '银川某某支架有限公司';

beforeAll(async () => {
  ctx = await setup({ dataEncryptionKey: randomBytes(32).toString('base64') }, storage);
  const cs: Client[] = [];
  const people: Array<[string, string, string[]]> = [
    ['管理员', '13800000001', ['admin']],
    ['采购', '13800000002', ['buyer']],
    ['马总', '13800000003', ['gm']],
    ['财务', '13800000004', ['finance']],
    ['李四', '13800000005', []],
    ['仓管', '13800000007', ['warehouse']],
  ];
  for (const [name, phone, roles] of people) {
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, warehouse] = cs as any;
  pa = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
  pb = (await buyer.post('/api/projects', { name: 'B 车棚' })).json().id;
  s1 = (await staff.post('/api/suppliers', { name: NAME1, contact: '王', phone: '13911112222' })).json().id;
  s2 = (await staff.post('/api/suppliers', { name: NAME2, contact: '李', phone: '13911113333' })).json().id;
  cable = (await staff.post('/api/materials', { name: '电缆', spec: '3×95', category: '电缆', priceUnit: '米' })).json().id;
  gift = (await staff.post('/api/materials', { name: '接头', spec: '', category: '其他', priceUnit: '个' })).json().id;
});
afterAll(() => ctx.close());

const line = (materialId: number, unitPrice: string, quantity: string) => ({ materialId, unitPrice, quantity, unitKey: '' });
async function submit(over: Record<string, unknown> = {}) {
  const c = {
    projectId: pa, supplierId: s1, items: [line(cable, '10', '100')], freight: '0', discount: '0', expectedOn: addDays(today, 10),
    deliveryType: 'warehouse', address: '', receiver: '张三', remark: '', urgent: false, urgentReason: '', ...over,
  };
  const id = (await staff.post('/api/orders', { clientKey: `stats-test-key-${++seq}`, content: c })).json().id as number;
  expect((await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).statusCode).toBe(200);
  return id;
}
const approve = async (id: number) => expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
async function paid(over: Record<string, unknown> = {}) {
  const id = await submit(over);
  await approve(id);
  const holder = over.supplierId === s2 ? NAME2 : NAME1;
  expect((await finance.post(`/api/orders/${id}/pay`, { version: 1, holder, bank: '工商银行', account: '6222021234567890123', paidOn: today })).statusCode).toBe(200);
  return id;
}
async function receive(id: number, amounts: Array<[string, string]>, deliveredOn = today) {
  const d = (await staff.get(`/api/orders/${id}`)).json();
  const photo = (await staff.upload(`/api/orders/${id}/photos?name=a.jpg`, JPG)).json().id;
  const r = await staff.post(`/api/orders/${id}/deliveries`, {
    clientKey: `delivery-key-${++seq}`, deliveredOn, deliveryType: d.order.deliveryType, remark: '', photoIds: [photo],
    items: d.receiving.items.map((i: any, n: number) => ({ itemId: i.id, received: amounts[n]?.[0] ?? '', accepted: amounts[n]?.[1] ?? '', reason: amounts[n] && amounts[n]![0] !== amounts[n]![1] ? '坏了' : '' })),
  });
  expect(r.statusCode).toBe(200);
}
/** 测试里直接改日期，模拟以前的单 */
const setOrder = (id: number, v: Record<string, unknown>) => ctx.db.updateTable('purchase_orders').set(v as any).where('id', '=', id).execute();
const stats = async (qs = '', c = gm) => (await c.get(`/api/stats${qs}`)).json();
const supplier = async (id: number, c = gm) => (await c.get(`/api/suppliers/${id}`)).json().stats;

describe('统计', () => {
  let o1 = 0, o2 = 0, o3 = 0;

  it('没有数据时全是 0；总经理、管理员和财务能看和导出，采购员不能', async () => {
    expect(await stats()).toEqual({ total: { orders: 0, approved: '0.00', paid: '0.00', refund: '0.00', unreceived: '0.00', expenses: '0.00' }, month: [], project: [], supplier: [] });
    for (const c of [gm, admin, finance]) for (const u of ['', '/export']) expect((await c.get(`/api/stats${u}`)).statusCode).toBe(200);
    for (const c of [staff, warehouse, buyer]) for (const u of ['', '/export']) expect((await c.get(`/api/stats${u}`)).statusCode).toBe(403);
    expect((await new Client(ctx.app).get('/api/stats')).statusCode).toBe(401);
  });

  it('月份写错、前后颠倒时说清楚', async () => {
    for (const qs of ['?from=2026-13', '?to=abc', '?from=2026-05&to=2026-04']) expect((await gm.get(`/api/stats${qs}`)).statusCode).toBe(400);
  });

  it('批准、付款、退款、未到货分别加总；待审批、作废、撤回修改的不算', async () => {
    // 1000 + 运费 50 − 优惠 100 = 950；到了 40 合格 30
    o1 = await paid({ freight: '50', discount: '100' });
    await receive(o1, [['40', '30']]);
    // 2000，只批准没付款
    o2 = await submit({ projectId: pb, supplierId: s2, items: [line(cable, '20', '100')] });
    await approve(o2);
    // 600，付了款没到
    o3 = await paid({ projectId: pb, items: [line(cable, '6', '100')] });
    await submit();
    const gone = await submit();
    await approve(gone);
    expect((await staff.post(`/api/orders/${gone}/void`, { reason: '不买了' })).statusCode).toBe(200);
    const back = await submit();
    await approve(back);
    expect((await staff.post(`/api/orders/${back}/revise`, { version: 1 })).statusCode).toBe(200);

    const r = await stats();
    // o1 还没到：不合格的 10 要先定怎么处理，剩 60 没到，60×10×90% = 540
    expect(r.total).toEqual({ orders: 3, approved: '3550.00', paid: '1550.00', refund: '0.00', unreceived: '1140.00', expenses: '0.00' });
    expect(r.project.map((x: any) => [x.name, x.orders, x.approved, x.paid, x.unreceived])).toEqual([
      ['B 车棚', 2, '2600.00', '600.00', '600.00'],
      ['A 厂房', 1, '950.00', '950.00', '540.00'],
    ]);
    expect(r.supplier.map((x: any) => [x.name, x.approved])).toEqual([[NAME2, '2000.00'], [NAME1, '1550.00']]);
    expect(r.month).toHaveLength(1);
    // 和首页"已付款未到货"是同一个数
    expect((await gm.get('/api/orders/unreceived')).json().amount).toBe(r.total.unreceived);
  });

  it('退款算进去；作废退款、作废付款以后减掉', async () => {
    const x = (await staff.get(`/api/orders/${o1}`)).json().receiving.exceptions[0].id;
    await staff.post(`/api/orders/${o1}/exceptions/${x}/method`, { method: 'refund' });
    const f = (await finance.upload(`/api/orders/${o1}/refund-files?name=r.pdf`, PDF)).json().id;
    const r = await finance.post(`/api/orders/${o1}/refunds`, { exceptionIds: [x], amount: '90', refundedOn: today, fileIds: [f] });
    expect(r.statusCode).toBe(200);
    expect((await stats()).total.refund).toBe('90.00');
    expect((await supplier(s1)).refund).toBe('90.00');
    // 采购员看得到次数和比率，看不到金额
    const mine = await supplier(s1, buyer);
    expect(mine).toMatchObject({ amount: null, refund: null, unreceived: null });
    expect(mine.orders).toBeGreaterThan(0);
    for (const c of [admin, finance]) expect((await supplier(s1, c)).amount).not.toBeNull();
    const refundId = (await ctx.db.selectFrom('refunds').select('id').executeTakeFirstOrThrow()).id;
    expect((await finance.post(`/api/orders/${o1}/refunds/${refundId}/void`, { reason: '填错' })).statusCode).toBe(200);
    expect((await stats()).total.refund).toBe('0.00');

    expect((await finance.post(`/api/orders/${o3}/payment/void`, { reason: '填错' })).statusCode).toBe(200);
    expect((await stats()).total).toMatchObject({ orders: 3, approved: '3550.00', paid: '950.00', unreceived: '540.00' });
  });

  it('按北京时间分月份，可以选一段时间', async () => {
    // 北京时间 2 月 1 日 00:30，国际时间还是 1 月 31 日
    await setOrder(o1, { approved_at: new Date('2025-02-01T00:30:00+08:00') });
    await setOrder(o2, { approved_at: new Date('2025-01-31T23:59:59+08:00') });
    await setOrder(o3, { approved_at: new Date('2024-12-31T12:00:00+08:00') });
    expect((await stats()).month.map((m: any) => [m.key, m.name, m.approved])).toEqual([
      ['2025-02', '2025 年 2 月', '950.00'],
      ['2025-01', '2025 年 1 月', '2000.00'],
      ['2024-12', '2024 年 12 月', '600.00'],
    ]);
    expect((await stats('?from=2025-01&to=2025-01')).total).toMatchObject({ orders: 1, approved: '2000.00' });
    expect((await stats('?from=2025-01')).total.orders).toBe(2);
    expect((await stats('?to=2024-12')).total.orders).toBe(1);
    expect((await stats('?from=2026-01&to=2026-12')).total.orders).toBe(0);
  });

  it('导出的 Excel：每张表的合计都对得上，金额是数字', async () => {
    const res = await admin.get('/api/stats/export?from=2025-01&to=2025-12');
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(decodeURIComponent(String(res.headers['content-disposition']))).toContain('采购统计 2025-01 到 2025-12.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['说明', '按月份', '按项目', '按供应商', '采购单明细', '费用明细']);
    for (const name of ['按月份', '按项目', '按供应商']) {
      const ws = wb.getWorksheet(name)!;
      expect((ws.lastRow!.values as any[]).slice(1)).toEqual(['合计', 2, 2950, 950, 0, 540, ...(name === '按供应商' ? [] : [0])]);
    }
    const ws = wb.getWorksheet('采购单明细')!;
    expect(ws.rowCount).toBe(4);
    const row = (ws.getRow(2).values as any[]).slice(1);
    expect(row[0]).toMatch(/^CG/);
    expect(row.slice(1, 4)).toEqual(['2025-02-01', 'A 厂房', NAME1]);
    expect(row.slice(7)).toEqual([950, today, 950, 0, 540]);
    expect((ws.lastRow!.values as any[])[8]).toBe(2950);
  });
});

describe('费用也算进统计', () => {
  it('按付款日期和项目单独一列，退回的减掉，登记作废的不算；不算进已付款和供应商', async () => {
    const before = await stats();
    const make = async (projectId: number | null, type: string, amount: string) => {
      const id = (await staff.post('/api/expenses', { clientKey: `stats-fee-key-${++seq}`, type, projectId, reason: '买扎带', occurredOn: type === 'dining' ? today : null, amount })).json().id;
      expect((await gm.post(`/api/expenses/${id}/approve`, { version: 1 })).statusCode).toBe(200);
      return id as number;
    };
    const pay = async (id: number, paidOn: string, version = 2) => expect((await finance.post(`/api/expenses/${id}/pay`, { version, paidOn })).statusCode).toBe(200);
    const a = await make(pa, 'advance', '1000');
    await pay(a, today);
    await staff.upload(`/api/expenses/${a}/files?name=a.pdf`, Buffer.from('%PDF-1.4 receipt'));
    await staff.post(`/api/expenses/${a}/settle`, { version: 3, amount: '700' });
    await gm.post(`/api/expenses/${a}/approve`, { version: 4 });
    const back = await finance.post(`/api/expenses/${a}/pay`, { version: 5, paidOn: today });
    expect(back.statusCode).toBe(200);
    const b = await make(null, 'advance', '200');
    await pay(b, today);

    const r = await stats();
    expect(r.total).toEqual({ ...before.total, expenses: '900.00' });
    expect(r.supplier).toEqual(before.supplier);
    expect(r.project.find((p: any) => p.key === String(pa)).expenses).toBe('700.00');
    expect(r.project.at(-1)).toMatchObject({ key: 'none', name: '没选项目', orders: 0, approved: '0.00', expenses: '200.00' });
    expect(r.month.find((m: any) => m.key === today.slice(0, 7)).expenses).toBe('900.00');
    expect((await stats('?to=2025-12')).total.expenses).toBe('0.00');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await gm.get('/api/stats/export')).rawPayload as any);
    for (const name of ['按月份', '按项目']) expect((wb.getWorksheet(name)!.lastRow!.values as any[]).at(-1)).toBe(900);
    const fee = wb.getWorksheet('费用明细')!;
    expect(fee.rowCount).toBe(5);
    expect((fee.lastRow!.values as any[]).at(-1)).toBe(900);

    expect((await finance.post(`/api/expenses/${b}/payment/void`, { version: 3, reason: '登记错了' })).statusCode).toBe(200);
    expect((await stats()).total.expenses).toBe('700.00');
  });
});

describe('供应商合作统计', () => {
  let id = 0;
  const NAME = '宁夏某某新供应商';
  const buy = async (over: Record<string, unknown> = {}) => {
    const o = await submit({ supplierId: id, ...over });
    await approve(o);
    expect((await finance.post(`/api/orders/${o}/pay`, { version: 1, holder: NAME, bank: '工商银行', account: '6222021234567890123', paidOn: today })).statusCode).toBe(200);
    return o;
  };

  it('没合作过时，比率是空的；员工和仓管看不到', async () => {
    id = (await staff.post('/api/suppliers', { name: NAME, contact: '赵', phone: '13911114444' })).json().id;
    expect(await supplier(id)).toEqual({
      orders: 0, amount: '0.00', refund: '0.00', unreceived: '0.00', onTime: { rate: null, orders: 0 }, quality: null, rating: { average: null, count: 0 }, comments: [],
    });
    for (const c of [staff, warehouse]) expect(await supplier(id, c)).toBeNull();
  });

  it('准时率：看最后一批；过期没到的也算不准时；还没到期的先不算', async () => {
    // 准时到齐
    await receive(await buy(), [['100', '100']]);
    expect((await supplier(id)).onTime).toEqual({ rate: '100', orders: 1 });
    // 分两批，第二批晚了
    const late = await buy();
    await receive(late, [['50', '50']]);
    expect((await supplier(id)).onTime).toEqual({ rate: '100', orders: 1 });
    await setOrder(late, { expected_on: addDays(today, -1) });
    await receive(late, [['50', '50']]);
    expect((await supplier(id)).onTime).toEqual({ rate: '50', orders: 2 });
    // 过了预计到货日一直没到
    const never = await buy();
    expect((await supplier(id)).onTime.orders).toBe(2);
    await setOrder(never, { expected_on: addDays(today, -3) });
    expect(await supplier(id)).toMatchObject({ orders: 3, amount: '3000.00', unreceived: '1000.00', onTime: { rate: '33.3', orders: 3 } });
  });

  it('合格率按金额算，赠送的不影响；作废的验收不算', async () => {
    // 前面收了 2000 元都合格；这次 1000 元里 900 元合格，赠送的全坏
    const o = await buy({ items: [line(cable, '10', '100'), line(gift, '0', '10')] });
    await receive(o, [['100', '90'], ['10', '0']]);
    // 2900 ÷ 3000 = 96.666…，只舍不入
    expect((await supplier(id)).quality).toBe('96.6');
    const d = await ctx.db.selectFrom('deliveries').select('id').where('order_id', '=', o).executeTakeFirstOrThrow();
    expect((await staff.post(`/api/orders/${o}/deliveries/${d.id}/void`, { reason: '填错' })).statusCode).toBe(200);
    expect((await supplier(id)).quality).toBe('100');
  });

  it('平均评分保留 1 位小数，列出评价', async () => {
    const orders = await ctx.db.selectFrom('purchase_orders').select('id').where('supplier_id', '=', id).orderBy('id').limit(3).execute();
    const user = await ctx.db.selectFrom('users').select('id').where('phone', '=', '13800000005').executeTakeFirstOrThrow();
    for (const [n, stars] of [5, 4, 4].entries()) {
      await ctx.db.insertInto('supplier_ratings').values({ order_id: orders[n]!.id, supplier_id: id, stars, comment: n ? null : '送得快', created_by: user.id }).execute();
    }
    const s = await supplier(id);
    expect(s.rating).toEqual({ average: '4.3', count: 3 });
    expect(s.comments).toHaveLength(3);
    expect(s.comments[2]).toMatchObject({ stars: 5, comment: '送得快', user: '李四' });
  });
});

it('百分比只舍不入', () => {
  expect(percent(9999n, 10000n)).toBe('99.9');
  expect(percent(0n, 10n)).toBe('0');
  expect(percent(0n, 0n)).toBeNull();
});

it('第二期预留的表已经建好，程序同样没有删除权限', async () => {
  for (const t of ['recognition_jobs', 'kit_templates', 'kit_template_items', 'warranties', 'approval_delegations']) {
    expect((await sql<{ n: number }>`select count(*) as n from ${sql.table(t)}`.execute(ctx.db)).rows[0]!.n).toBe(0);
    await expect(sql`delete from ${sql.table(t)}`.execute(ctx.db)).rejects.toThrow(/denied/);
  }
});
