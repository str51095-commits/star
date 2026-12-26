import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { dispatchOne } from '../src/notify/dispatcher.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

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
let admin: Client, buyer: Client, gm: Client, finance: Client, staff: Client, other: Client, warehouse: Client;
let project = 0, seq = 0;
const today = todayCN();

beforeAll(async () => {
  ctx = await setup({ dataEncryptionKey: randomBytes(32).toString('base64') }, storage);
  const cs: Client[] = [];
  const people: Array<[string, string, string[]]> = [
    ['管理员', '13800000001', ['admin']],
    ['采购', '13800000002', ['buyer']],
    ['马总', '13800000003', ['gm']],
    ['财务', '13800000004', ['finance']],
    ['李四', '13800000005', []],
    ['王五', '13800000006', []],
    ['仓管', '13800000007', ['warehouse']],
  ];
  for (const [name, phone, roles] of people) {
    const id = await createUser(ctx.db, { name, phone, roles: roles as any });
    await ctx.db.updateTable('users').set({ push_mode: 'owner' }).where('id', '=', id).execute();
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, other, warehouse] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
});
afterAll(() => ctx.close());

const body = (over: Record<string, unknown> = {}) => ({ clientKey: `key-${++seq}-abcdef`, type: 'entertain', projectId: null, reason: '请某某局吃饭，5 个人', occurredOn: today, amount: '1000', ...over });
const get = async (id: number, c = staff) => (await c.get(`/api/expenses/${id}`)).json();
async function create(over: Record<string, unknown> = {}, c = staff): Promise<number> {
  const r = await c.post('/api/expenses', body(over));
  if (r.statusCode !== 200) throw new Error(r.body);
  return r.json().id;
}
async function act(id: number, path: string, c: Client, extra: Record<string, unknown> = {}) {
  const { version } = await get(id, admin);
  return c.post(`/api/expenses/${id}/${path}`, { version, ...extra });
}
async function ok(id: number, path: string, c: Client, extra: Record<string, unknown> = {}) {
  const r = await act(id, path, c, extra);
  expect(r.statusCode, `${path} ${r.body}`).toBe(200);
}

describe('填写', () => {
  it('检查金额、日期和事由', async () => {
    const err = async (over: object) => (await staff.post('/api/expenses', body(over))).json().error as string;
    expect(await err({ amount: '0' })).toContain('大于 0');
    expect(await err({ amount: '-5' })).toContain('不对');
    expect(await err({ amount: '10.001' })).toContain('两位小数');
    expect(await err({ amount: '1000001' })).toContain('100 万');
    expect(await err({ reason: '  ' })).toContain('事由');
    expect(await err({ occurredOn: null })).toContain('哪天应酬');
    expect(await err({ occurredOn: addDays(today, -1) })).toContain('提前报备');
    expect(await err({ type: 'reimburse', occurredOn: addDays(today, 1) })).toContain('不能晚于今天');
    expect(await err({ type: 'other' })).toContain('哪一种');
    expect(await err({ projectId: 9999 })).toContain('找不到这个项目');
  });

  it('连点两次只有一张；同时点也只有一张', async () => {
    const b = body({ type: 'advance', occurredOn: null });
    const rs = await Promise.all([1, 2, 3].map(() => staff.post('/api/expenses', b)));
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(new Set(rs.map((r) => r.json().id)).size).toBe(1);
  });
});

describe('谁能看、谁能批', () => {
  it('采购员、仓管、别的员工看不到；自己、总经理、管理员、财务能看', async () => {
    const id = await create();
    for (const c of [buyer, warehouse, other]) {
      expect((await c.get(`/api/expenses/${id}`)).statusCode).toBe(404);
      expect((await c.get('/api/expenses?scope=all')).statusCode).toBe(403);
      expect((await c.get('/api/expenses')).json().total).toBe(0);
    }
    for (const c of [staff, gm, admin, finance]) expect((await c.get(`/api/expenses/${id}`)).statusCode).toBe(200);
    expect((await finance.get('/api/expenses?scope=all&status=pending')).json().items.some((e: any) => e.id === id)).toBe(true);
    for (const c of [staff, finance]) expect((await act(id, 'approve', c)).statusCode).toBe(403);
    for (const c of [buyer, warehouse, other]) expect((await act(id, 'approve', c)).statusCode).toBe(404);
    for (const c of [gm, admin, staff]) expect((await act(id, 'pay', c, { paidOn: today })).statusCode).toBe(403);
    expect((await act(id, 'pay', finance, { paidOn: today })).statusCode).toBe(409);
    await ok(id, 'approve', admin);
  });

  it('总经理能批自己的；财务申请的自己不能批', async () => {
    await ok(await create({}, gm), 'approve', gm);
    expect((await act(await create({}, finance), 'approve', finance)).statusCode).toBe(403);
  });

  it('推送和待办：不写事由，发给对的人', async () => {
    await ctx.db.updateTable('notify_messages').set({ status: 'skipped' }).execute();
    const id = await create({ amount: '688.5' });
    const msgs = () => ctx.db.selectFrom('notify_messages as n').innerJoin('users as u', 'u.id', 'n.user_id').select(['n.event', 'n.title', 'n.content', 'u.name', 'n.status']).where('n.expense_id', '=', id).orderBy('n.id').execute();
    expect((await msgs()).map((m) => [m.event, m.name])).toEqual([['pending', '马总']]);
    expect((await msgs())[0]!.title).toMatch(/^待审批｜应酬申请｜李四｜688\.50 元｜单号 FY\d{8}-\d+$/);
    expect((await admin.get('/api/todos')).body).toContain('费用单等你审批');
    expect((await buyer.get('/api/todos')).body).not.toContain('费用单');
    await ok(id, 'approve', gm);
    const all = await msgs();
    expect(all.map((m) => [m.event, m.name])).toEqual([['pending', '马总'], ['to_pay', '财务'], ['approved', '李四']]);
    expect(JSON.stringify(all)).not.toContain('某某局');
    // 已经批了，待审批的不再发；待付款和已批准的照发
    const sent: string[] = [];
    const channel = { send: async (m: any) => (sent.push(m.title), { accepted: true, code: '200', shortCode: 'x', error: null }) } as any;
    const noon = new Date(`${today}T04:00:00Z`);
    await ctx.db.updateTable('notify_messages').set({ next_at: new Date(0) }).where('expense_id', '=', id).execute();
    for (let i = 0; i < 4; i++) await dispatchOne(ctx.db, { channel, publicUrl: 'https://x', now: () => noon });
    expect((await msgs()).map((m) => m.status)[0]).toBe('skipped');
    expect(sent.map((t) => t.split('｜')[0])).toEqual(['待付款', '已批准']);
    expect((await finance.get('/api/todos')).body).toContain('费用单等你付款或退补');
  });
});

describe('修改、驳回、作废', () => {
  it('驳回后改了再交；审批时内容变了要重新看；日子过了也能再交', async () => {
    const id = await create();
    expect((await act(id, 'reject', gm, { reason: '' })).statusCode).toBe(400);
    await ok(id, 'reject', gm, { reason: '人太多' });
    expect(await get(id)).toMatchObject({ status: 'rejected', rejectReason: '人太多' });
    await ctx.db.updateTable('expenses').set({ occurred_on: addDays(today, -3) }).where('id', '=', id).execute();
    const old = await get(id);
    const { clientKey: _k, ...b } = body({ amount: '600', occurredOn: addDays(today, -3) });
    expect((await other.put(`/api/expenses/${id}`, { ...b, version: old.version })).statusCode).toBe(404);
    expect((await gm.put(`/api/expenses/${id}`, { ...b, version: old.version })).statusCode).toBe(403);
    expect((await staff.put(`/api/expenses/${id}`, { ...b, version: old.version })).statusCode).toBe(200);
    expect((await gm.post(`/api/expenses/${id}/approve`, { version: old.version })).statusCode).toBe(409);
    await ok(id, 'approve', gm);
    expect(await get(id)).toMatchObject({ status: 'to_pay', amount: '600.00', due: '600.00' });
    expect((await staff.put(`/api/expenses/${id}`, { ...b, version: (await get(id)).version })).statusCode).toBe(409);
  });

  it('付款前本人或总经理能作废；付款后不能', async () => {
    const id = await create();
    expect((await act(id, 'void', finance, { reason: 'x' })).statusCode).toBe(403);
    await ok(id, 'void', staff, { reason: '不去了' });
    expect((await act(id, 'approve', gm)).statusCode).toBe(409);
    const two = await create();
    await ok(two, 'approve', gm);
    await ok(two, 'pay', finance, { paidOn: today });
    expect((await act(two, 'void', staff, { reason: '不去了' })).statusCode).toBe(409);
  });
});

describe('付款和报销', () => {
  it('垫付：批了就付，付完就完成；金额以批准的为准；登记错了能作废重来', async () => {
    const id = await create({ type: 'reimburse', amount: '86.4', reason: '买螺丝', projectId: project });
    await ok(id, 'approve', gm);
    expect((await act(id, 'pay', finance, { paidOn: addDays(today, 1) })).json().error).toContain('不能晚于今天');
    const { version } = await get(id);
    const rs = await Promise.all([1, 2].map(() => finance.post(`/api/expenses/${id}/pay`, { version, paidOn: today, amount: '9999' })));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await get(id)).toMatchObject({ status: 'done', project: { id: project }, payments: [{ kind: 'pay', amount: '86.40', voided: false }] });
    expect((await act(id, 'payment/void', gm, { reason: '错' })).statusCode).toBe(403);
    await ok(id, 'payment/void', finance, { reason: '日期错了' });
    await ok(id, 'pay', finance, { paidOn: addDays(today, -1) });
    const e = await get(id);
    expect(e.status).toBe('done');
    expect(e.payments.map((p: any) => p.voided)).toEqual([true, false]);
    expect((await act(id, 'settle', staff, { amount: '1' })).statusCode).toBe(409);
  });

  async function given(amount = '1000') {
    const id = await create({ amount });
    await ok(id, 'approve', gm);
    await ok(id, 'pay', finance, { paidOn: today });
    expect((await get(id)).status).toBe('to_settle');
    return id;
  }

  it('应酬：花少了退回，花多了补付，正好就完成', async () => {
    for (const [actual, kind, amount] of [['850.5', 'refund', '149.50'], ['1200', 'topup', '200.00'], ['0', 'refund', '1000.00']] as const) {
      const id = await given();
      expect((await act(id, 'settle', gm, { amount: actual })).statusCode).toBe(403);
      await ok(id, 'settle', staff, { amount: actual, note: '实际 4 个人' });
      expect(await get(id)).toMatchObject({ status: 'settling', balance: { kind, amount }, due: null });
      expect((await act(id, 'pay', finance, { paidOn: today })).statusCode).toBe(409);
      await ok(id, 'approve', gm);
      expect(await get(id)).toMatchObject({ status: 'to_balance', due: amount, statusLabel: kind === 'refund' ? '待退回多余的钱' : '待补付' });
      await ok(id, 'pay', finance, { paidOn: today });
      expect(await get(id)).toMatchObject({ status: 'done', payments: [{ kind: 'pay' }, { kind, amount }] });
      await ok(id, 'payment/void', finance, { reason: '填错' });
      expect((await get(id)).status).toBe('to_balance');
    }
    const id = await given();
    await ok(id, 'settle', staff, { amount: '1000' });
    await ok(id, 'approve', gm);
    expect(await get(id)).toMatchObject({ status: 'done', balance: null });
    expect((await act(id, 'payment/void', finance, { reason: 'x' })).statusCode).toBe(400);
  });

  it('报销被驳回，改了再报', async () => {
    const id = await given();
    await ok(id, 'settle', staff, { amount: '1500' });
    await ok(id, 'reject', gm, { reason: '没有发票' });
    expect(await get(id)).toMatchObject({ status: 'to_settle', rejectReason: '没有发票' });
    expect((await staff.get('/api/todos')).body).toContain('没有发票');
    await ok(id, 'settle', staff, { amount: '900' });
    expect(await get(id)).toMatchObject({ status: 'settling', rejectReason: null, actualAmount: '900.00' });
  });
});

describe('票据和回单', () => {
  it('申请人传票据，财务传回单；无关的人看不到', async () => {
    const id = await create();
    const up = (c: Client, p: string) => c.upload(`/api/expenses/${id}/${p}?name=a.jpg`, JPG);
    expect((await up(other, 'files')).statusCode).toBe(404);
    expect((await up(gm, 'files')).statusCode).toBe(403);
    const f = (await up(staff, 'files')).json().id;
    expect((await up(finance, 'receipts')).statusCode).toBe(409);
    await ok(id, 'approve', gm);
    expect((await up(staff, 'files')).statusCode).toBe(409);
    await ok(id, 'pay', finance, { paidOn: today });
    const r = (await up(finance, 'receipts')).json().id;
    for (const a of [f, r]) {
      for (const c of [staff, gm, finance]) expect((await c.get(`/api/attachments/${a}`)).statusCode).toBe(200);
      for (const c of [buyer, warehouse, other]) expect((await c.get(`/api/attachments/${a}`)).statusCode).toBe(404);
    }
    expect(await get(id)).toMatchObject({ files: [{ id: f }], receipts: [{ id: r }] });
    expect((await staff.post(`/api/expenses/${id}/files/${r}/void`)).statusCode).toBe(404);
    expect((await staff.post(`/api/expenses/${id}/files/${f}/void`)).statusCode).toBe(200);
    expect((await get(id)).files).toEqual([]);
  });
});

it('没传合同时，付款页会提醒；传了就不提醒', async () => {
  const supplier = (await staff.post('/api/suppliers', { name: '宁夏某某电缆有限公司', contact: '王', phone: '13911112222' })).json().id;
  const cable = (await staff.post('/api/materials', { name: '电缆', spec: '3×95', category: '电缆', priceUnit: '米' })).json().id;
  const content = { projectId: project, supplierId: supplier, items: [{ materialId: cable, unitPrice: '10', quantity: '5', unitKey: '' }], freight: '0', discount: '0', expectedOn: addDays(today, 5), deliveryType: 'warehouse', address: '', receiver: '李四', remark: '', urgent: false, urgentReason: '' };
  const id = (await staff.post('/api/orders', { clientKey: 'order-key-123456', content })).json().id as number;
  expect((await staff.post(`/api/orders/${id}/submit`, { rev: 1, content })).statusCode).toBe(200);
  expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
  expect((await finance.get(`/api/orders/${id}/payment-form`)).json().noContract).toBe(true);
  expect((await staff.upload(`/api/orders/${id}/files?name=a.jpg`, JPG)).statusCode).toBe(200);
  expect((await finance.get(`/api/orders/${id}/payment-form`)).json().noContract).toBe(false);
});
