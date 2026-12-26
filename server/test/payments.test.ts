import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { SecretBox } from '../src/lib/secretbox.js';
import { payWarnings } from '../src/payments/service.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

const KEY = randomBytes(32).toString('base64');
const PDF = Buffer.from('%PDF-1.4 bank receipt 12345');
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
let project = 0, supplier = 0, cable = 0, seq = 0;
const today = todayCN();
const NUM = '6222021234567890123';
const good = { holder: '宁夏某某电缆有限公司', bank: '工商银行银川分行', account: '6222 0212 3456 7890 123' };

beforeAll(async () => {
  ctx = await setup({ dataEncryptionKey: KEY }, storage);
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
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, other, warehouse] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
  supplier = (await staff.post('/api/suppliers', { name: good.holder, contact: '王', phone: '13911112222' })).json().id;
  cable = (await staff.post('/api/materials', { name: '电缆', spec: '3×95', category: '电缆', priceUnit: '米' })).json().id;
});
afterAll(() => ctx.close());

const content = (over: Record<string, unknown> = {}) => ({
  projectId: project,
  supplierId: supplier,
  items: [{ materialId: cable, unitPrice: '58.2', quantity: '1000', unitKey: '' }],
  freight: '300',
  expectedOn: addDays(today, 10),
  deliveryType: 'warehouse',
  address: '',
  receiver: '张三',
  remark: '',
  urgent: false,
  urgentReason: '',
  ...over,
});
async function approved(over = {}) {
  const c = content(over);
  const id = (await staff.post('/api/orders', { clientKey: `pay-test-key-${++seq}`, content: c })).json().id as number;
  const no = (await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).json().orderNo as string;
  expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
  return { id, no };
}
const pay = (id: number, over: Record<string, unknown> = {}, who = finance) => who.post(`/api/orders/${id}/pay`, { version: 1, ...good, paidOn: today, ...over });
const detail = async (c: Client, id: number) => (await c.get(`/api/orders/${id}`)).json();

describe('加密', () => {
  it('能还原；每次密文不同；换密钥、改内容、挪到别家都解不开', () => {
    const box = new SecretBox(KEY);
    const a = box.seal(NUM, 'supplier:1');
    expect(a).not.toContain(NUM);
    expect(box.seal(NUM, 'supplier:1')).not.toBe(a);
    expect(box.open(a, 'supplier:1')).toBe(NUM);
    expect(box.open(a, 'supplier:2')).toBeNull();
    expect(new SecretBox(randomBytes(32).toString('base64')).open(a, 'supplier:1')).toBeNull();
    expect(box.open(a.slice(0, -4) + 'AAAA', 'supplier:1')).toBeNull();
    expect(() => new SecretBox('').seal(NUM, 'x')).toThrow('加密密钥');
  });
  it('提醒规则：括号全角半角、空格不算不同', () => {
    const last = { holder: '甲（宁夏）公司', bank: '工行', account: '1234567890', tail: '7890' };
    expect(payWarnings({ holder: '甲(宁夏) 公司', bank: '工行', account: '12345-67890' }, '甲（宁夏）公司', last)).toEqual([]);
    expect(payWarnings({ holder: '张三', bank: '工行', account: '1234567899' }, '甲（宁夏）公司', last).map((w) => w.code)).toEqual(['account_changed', 'holder_mismatch']);
    expect(payWarnings({ holder: '甲', bank: 'x', account: '1' }, '甲', null)).toEqual([]);
  });
});

describe('登记付款', () => {
  it('只有财务能登记；没批准的不能付；日期、账号要对；金额只认批准金额', async () => {
    const o = await approved();
    for (const c of [admin, buyer, gm, staff, warehouse]) {
      expect((await pay(o.id, {}, c)).statusCode).toBe(403);
      expect((await c.get(`/api/orders/${o.id}/payment-form`)).statusCode).toBe(403);
    }
    const form = (await finance.get(`/api/orders/${o.id}/payment-form`)).json();
    expect(form).toMatchObject({ amount: '58500.00', supplier: good.holder, last: null, version: 1 });
    expect((await pay(o.id, { paidOn: addDays(today, 1) })).json().error).toContain('不能晚于今天');
    expect((await pay(o.id, { account: '12ab' })).json().error).toContain('账号不对');
    expect((await pay(o.id, { holder: ' ' })).json().error).toBe('请填写收款户名');
    expect((await pay(o.id, { version: 2 })).statusCode).toBe(409);
    expect((await pay(o.id, { amount: '1.00' })).statusCode).toBe(200);
    const d = await detail(finance, o.id);
    expect(d.order.status).toBe('to_receive');
    expect(d.payment).toMatchObject({ amount: '58500.00', paidOn: today, by: '财务', account: { holder: good.holder, tail: '0123', account: NUM } });
    expect(d.can).toMatchObject({ pay: false, voidPayment: true, revise: false, void: false });

    const c = content();
    const id = (await staff.post('/api/orders', { clientKey: `pay-test-key-${++seq}`, content: c })).json().id;
    expect((await pay(id)).statusCode).toBe(404);
    await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true });
    expect((await pay(id)).json().error).toContain('待审批');
  });

  it('同时点两次、绕过程序直接写数据库，都只有一笔', async () => {
    const o = await approved();
    const codes = (await Promise.all([pay(o.id), pay(o.id), pay(o.id)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409]);
    const rows = await ctx.db.selectFrom('payments').selectAll().where('order_id', '=', o.id).execute();
    expect(rows).toHaveLength(1);
    await expect(
      ctx.db.insertInto('payments').values({ order_id: o.id, order_version: 1, amount: 1, account_id: rows[0]!.account_id, paid_on: today, created_by: 1 }).execute(),
    ).rejects.toThrow(/uk_payment_active/);
    await expect(ctx.db.deleteFrom('payments').where('id', '=', rows[0]!.id).execute()).rejects.toThrow(/denied/);
    await expect(ctx.db.deleteFrom('supplier_bank_accounts').execute()).rejects.toThrow(/denied/);
    // 同一个账户只存一条
    expect(await ctx.db.selectFrom('supplier_bank_accounts').select('id').execute()).toHaveLength(1);
  });

  it('付款以后不能撤回修改，也不能作废', async () => {
    const o = await approved();
    await pay(o.id);
    expect((await staff.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(409);
    expect((await gm.post(`/api/orders/${o.id}/void`, { reason: 'x' })).statusCode).toBe(409);
    expect((await staff.put(`/api/orders/${o.id}/delivery`, { expectedOn: addDays(today, 20), deliveryType: 'warehouse', address: '', receiver: '李' })).statusCode).toBe(200);
  });

  it('账户变了或户名对不上：先提醒，确认核实后能登记，并留下记录', async () => {
    const o = await approved();
    expect((await finance.get(`/api/orders/${o.id}/payment-form`)).json().last).toMatchObject({ holder: good.holder, account: NUM });
    const changed = { holder: '张三', account: '6217000011112222333' };
    const r = await pay(o.id, changed);
    expect(r.statusCode).toBe(409);
    expect(r.json().warnings.map((w: any) => w.code)).toEqual(['account_changed', 'holder_mismatch']);
    expect(r.json().warnings[0].text).toBe(`户名、账号和上次付款时不一样。上次是：${good.holder}，${good.bank}，尾号 0123。`);
    // 只确认了一条不够
    expect((await pay(o.id, { ...changed, confirmed: ['account_changed'] })).statusCode).toBe(409);
    expect((await detail(finance, o.id)).order.status).toBe('to_pay');
    expect((await pay(o.id, { ...changed, confirmed: ['account_changed', 'holder_mismatch'] })).statusCode).toBe(200);
    expect((await detail(staff, o.id)).logs[0]).toMatchObject({ action: 'pay', label: '登记付款', detail: { warnings: ['account_changed', 'holder_mismatch'] } });
  });
});

describe('作废登记', () => {
  it('只有财务能作废，要写原因；回到待付款，可以重新登记；错的账户不再带出', async () => {
    const before = (await finance.get(`/api/orders/${(await approved()).id}/payment-form`)).json().last;
    const o = await approved();
    const all = ['account_changed', 'holder_mismatch'];
    await pay(o.id, { ...good, account: '6217999988887777', confirmed: all });
    for (const c of [admin, gm, buyer, staff]) expect((await c.post(`/api/orders/${o.id}/payment/void`, { reason: 'x' })).statusCode).toBe(403);
    expect((await finance.post(`/api/orders/${o.id}/payment/void`, {})).json().error).toBe('请填写作废原因');
    expect((await finance.post(`/api/orders/${o.id}/payment/void`, { reason: '账号输错' })).statusCode).toBe(200);
    expect((await finance.post(`/api/orders/${o.id}/payment/void`, { reason: '账号输错' })).statusCode).toBe(409);
    const d = await detail(finance, o.id);
    expect(d.order.status).toBe('to_pay');
    expect(d.payment).toBeNull();
    expect(d.can.pay).toBe(true);
    expect((await finance.get(`/api/orders/${o.id}/payment-form`)).json().last).toEqual(before);
    expect(await ctx.db.selectFrom('supplier_bank_accounts').select('void_reason').where('account_tail', '=', '7777').execute()).toEqual([{ void_reason: '账号输错' }]);
    expect((await pay(o.id, { confirmed: all })).statusCode).toBe(200);
    const rows = await ctx.db.selectFrom('payments').select(['voided_at', 'void_reason']).where('order_id', '=', o.id).orderBy('id').execute();
    expect(rows.map((r) => r.void_reason)).toEqual(['账号输错', null]);
    // 别的付款还在用的账户，不跟着作废
    await finance.post(`/api/orders/${o.id}/payment/void`, { reason: '日期错' });
    expect((await ctx.db.selectFrom('supplier_bank_accounts').select('voided_at').where('account_tail', '=', '0123').executeTakeFirstOrThrow()).voided_at).toBeNull();
  });
});

describe('账号保密', () => {
  it('完整账号只有财务、总经理和管理员能看；其他人后 4 位；仓管看不到账户；无关的人看不到单', async () => {
    const o = await approved();
    await pay(o.id, { confirmed: ['account_changed', 'holder_mismatch'] });
    for (const c of [finance, admin, gm]) {
      expect((await detail(c, o.id)).payment.account.account).toBe(NUM);
      expect((await c.get(`/api/suppliers/${supplier}`)).json().accounts[0]).toMatchObject({ account: NUM, lastPaidOn: today });
    }
    for (const c of [buyer, staff]) {
      const r = await c.get(`/api/orders/${o.id}`);
      expect(r.body).not.toContain(NUM);
      expect(r.json().payment.account).toMatchObject({ tail: '0123', account: null, full: false });
    }
    for (const c of [buyer]) {
      const r = await c.get(`/api/suppliers/${supplier}`);
      expect(r.body).not.toContain(NUM);
      expect(r.json().accounts[0].tail).toBe('0123');
    }
    const w = await warehouse.get(`/api/orders/${o.id}`);
    expect(w.json().payment).toMatchObject({ paidOn: today, account: null, receipts: null });
    expect(w.body).not.toContain('0123"');
    expect(w.body).not.toContain(good.bank);
    for (const c of [staff, warehouse]) expect((await c.get(`/api/suppliers/${supplier}`)).json().accounts).toBeNull();
    expect((await other.get(`/api/orders/${o.id}`)).statusCode).toBe(404);
  });
  it('数据库、操作记录、推送消息里都没有完整账号', async () => {
    const rows = [
      ...(await ctx.db.selectFrom('supplier_bank_accounts').selectAll().execute()),
      ...(await ctx.db.selectFrom('operation_logs').selectAll().execute()),
      ...(await ctx.db.selectFrom('notify_messages').selectAll().execute()),
    ];
    const text = JSON.stringify(rows);
    for (const n of [NUM, '6217000011112222333', '6217999988887777']) expect(text).not.toContain(n);
  });
});

describe('回单', () => {
  it('财务上传；只有财务、总经理和管理员能打开；作废后不显示', async () => {
    const o = await approved();
    const url = `/api/orders/${o.id}/payment/files`;
    expect((await finance.upload(`${url}?name=r.pdf`, PDF)).statusCode).toBe(404);
    await pay(o.id, { confirmed: ['account_changed', 'holder_mismatch'] });
    for (const c of [staff, buyer, gm]) expect((await c.upload(url, PDF)).statusCode).toBe(403);
    const fid = (await finance.upload(`${url}?name=r.pdf`, PDF)).json().id;
    for (const c of [finance, admin, gm]) expect((await c.get(`/api/attachments/${fid}`)).body).toBe(PDF.toString());
    for (const c of [buyer, staff, warehouse, other]) expect((await c.get(`/api/attachments/${fid}`)).statusCode).toBe(404);
    expect((await detail(buyer, o.id)).payment).toMatchObject({ receiptCount: 1, receipts: null });
    expect((await detail(finance, o.id)).payment.receipts).toMatchObject([{ id: fid, name: 'r.pdf' }]);
    expect((await gm.post(`${url}/${fid}/void`)).statusCode).toBe(403);
    expect((await finance.post(`${url}/${fid}/void`)).statusCode).toBe(200);
    expect((await detail(finance, o.id)).payment.receipts).toEqual([]);
    expect((await finance.get(`/api/attachments/${fid}`)).statusCode).toBe(404);
  });
});

describe('已付款未到货', () => {
  it('总经理、管理员、采购员、财务能看；金额不含运费；早到期的在前，过期的标出来', async () => {
    for (const c of [staff, warehouse]) expect((await c.get('/api/orders/unreceived')).statusCode).toBe(403);
    const o = await approved({ items: [{ materialId: cable, unitPrice: '1.5', quantity: '4', unitKey: '' }], discount: '1.5' });
    const was = (await gm.get('/api/orders/unreceived')).json();
    await pay(o.id, { confirmed: ['account_changed', 'holder_mismatch'] });
    await ctx.db.updateTable('purchase_orders').set({ expected_on: addDays(today, -2) }).where('id', '=', o.id).execute();
    for (const c of [gm, admin, buyer, finance]) {
      const r = (await c.get('/api/orders/unreceived?limit=3')).json();
      expect(r.total).toBe(was.total + 1);
      expect(Number(r.amount) - Number(was.amount)).toBeCloseTo(4.5);
      expect(r.overdue).toBe(1);
      expect(r.items).toHaveLength(3);
      expect(r.items[0]).toMatchObject({ orderNo: o.no, amount: '4.50', overdueDays: 2, paidOn: today });
    }
  });
});
