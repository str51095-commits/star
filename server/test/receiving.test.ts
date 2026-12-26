import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { enqueueInvoiceReminders, enqueueOverdue } from '../src/notify/messages.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

const PDF = Buffer.from('%PDF-1.4 some invoice 12345');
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
let project = 0, supplier = 0, cable = 0, panel = 0, gift = 0, seq = 0;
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
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, other, warehouse] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
  supplier = (await staff.post('/api/suppliers', { name: '宁夏某某电缆有限公司', contact: '王', phone: '13911112222' })).json().id;
  const mat = async (b: object) => (await staff.post('/api/materials', { spec: '', ...b })).json().id as number;
  cable = await mat({ name: '电缆', spec: '3×95', category: '电缆', priceUnit: '米' });
  panel = await mat({ name: '组件', spec: '550W', category: '组件', priceUnit: 'W', stockUnit: '块', unitsPerStock: '550' });
  gift = await mat({ name: '接头', category: '其他', priceUnit: '个' });
});
afterAll(() => ctx.close());

const line = (materialId: number, unitPrice: string, quantity: string) => ({ materialId, unitPrice, quantity, unitKey: '' });
async function paid(over: Record<string, unknown> = {}, who = staff) {
  const c = {
    projectId: project,
    supplierId: supplier,
    items: [line(cable, '10', '500')],
    freight: '300',
    discount: '0',
    expectedOn: addDays(today, 10),
    deliveryType: 'warehouse',
    address: '',
    receiver: '张三',
    remark: '',
    urgent: false,
    urgentReason: '',
    ...over,
  };
  const id = (await who.post('/api/orders', { clientKey: `recv-test-key-${++seq}`, content: c })).json().id as number;
  const no = (await who.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).json().orderNo as string;
  expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
  const account = { holder: '宁夏某某电缆有限公司', bank: '工商银行银川分行', account: '6222021234567890123' };
  expect((await finance.post(`/api/orders/${id}/pay`, { version: 1, ...account, paidOn: today })).statusCode).toBe(200);
  return { id, no };
}
const detail = async (id: number, c = staff) => (await c.get(`/api/orders/${id}`)).json();
const photo = async (id: number, c = staff) => (await c.upload(`/api/orders/${id}/photos?name=a.jpg`, JPG)).json().id as number;
/** 每种物资填 [实收, 合格] */
async function receive(id: number, amounts: Array<[string, string]>, over: Record<string, unknown> = {}, c = staff) {
  const d = await detail(id, c);
  return c.post(`/api/orders/${id}/deliveries`, {
    clientKey: `delivery-key-${++seq}`,
    deliveredOn: today,
    deliveryType: d.order.deliveryType,
    items: d.receiving.items.map((i: any, n: number) => ({ itemId: i.id, received: amounts[n]?.[0] ?? '', accepted: amounts[n]?.[1] ?? '', reason: amounts[n] && amounts[n]![0] !== amounts[n]![1] ? '外皮破损' : '' })),
    remark: '',
    photoIds: [await photo(id, c)],
    ...over,
  });
}
const stock = async (materialId: number) => Number((await ctx.db.selectFrom('stock').select('quantity').where('material_id', '=', materialId).executeTakeFirst())?.quantity ?? 0);
const unreceived = async (id: number) => (await gm.get('/api/orders/unreceived?limit=100')).json().items.find((o: any) => o.id === id);
const setMethod = (id: number, eid: number, method: string, c = staff) => c.post(`/api/orders/${id}/exceptions/${eid}/method`, { method });
async function refund(id: number, exceptionIds: number[], amount: string, c = finance) {
  const f = (await finance.upload(`/api/orders/${id}/refund-files?name=r.pdf`, PDF)).json().id;
  return c.post(`/api/orders/${id}/refunds`, { exceptionIds, amount, refundedOn: today, fileIds: [f] });
}
async function invoice(id: number, c = staff) {
  const f = await c.upload(`/api/orders/${id}/invoices?name=${encodeURIComponent('发票.pdf')}`, PDF);
  expect(f.statusCode).toBe(200);
  expect((await c.post(`/api/orders/${id}/invoices/complete`, { complete: true })).statusCode).toBe(200);
  return f.json().id as number;
}

describe('验收', () => {
  it('提交人自己验收，仓管可以代；其他人不行；没付款的不能验收', async () => {
    const o = await paid();
    for (const c of [buyer, gm, admin, finance]) expect((await receive(o.id, [['1', '1']], { photoIds: [1] }, c)).statusCode).toBe(403);
    expect((await other.upload(`/api/orders/${o.id}/photos`, JPG)).statusCode).toBe(404);
    expect((await buyer.upload(`/api/orders/${o.id}/photos`, JPG)).statusCode).toBe(403);
    expect((await detail(o.id)).can.receive).toBe(true);
    expect((await detail(o.id, buyer)).can.receive).toBe(false);
    expect((await receive(o.id, [['100', '100']])).statusCode).toBe(200);
    expect((await receive(o.id, [['100', '100']], {}, warehouse)).statusCode).toBe(200);
    const d = await detail(o.id);
    expect(d.order.status).toBe('partial');
    expect(d.receiving.deliveries.map((x: any) => [x.batchNo, x.by])).toEqual([[1, '李四'], [2, '仓管']]);
    expect(d.can.voidPayment).toBe(false);
    expect((await finance.post(`/api/orders/${o.id}/payment/void`, { reason: '错' })).statusCode).toBe(409);

    // 没付款的
    const c = { projectId: project, supplierId: supplier, items: [line(cable, '10', '5')], freight: '0', expectedOn: today, deliveryType: 'warehouse', address: '', receiver: '张三', remark: '', urgent: false, urgentReason: '' };
    const id = (await staff.post('/api/orders', { clientKey: `recv-test-key-${++seq}`, content: c })).json().id;
    await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true });
    expect((await staff.upload(`/api/orders/${id}/photos`, JPG)).json().error).toContain('待审批');
    expect((await detail(id)).receiving).toBeNull();
  });

  it('数量、照片、日期、原因都由服务器核对', async () => {
    const o = await paid();
    const err = async (...a: Parameters<typeof receive>) => (await receive(...a)).json().error as string;
    expect(await err(o.id, [['501', '501']])).toContain('只剩 500 米');
    expect(await err(o.id, [['10', '11']])).toContain('不能超过实收数');
    expect(await err(o.id, [['10', '9']], { items: [{ itemId: (await detail(o.id)).receiving.items[0].id, received: '10', accepted: '9', reason: ' ' }] })).toContain('请写明原因');
    expect(await err(o.id, [['1.2345', '1']])).toContain('最多 3 位小数');
    expect(await err(o.id, [])).toContain('这次到了多少');
    expect(await err(o.id, [['1', '1']], { photoIds: [] })).toContain('至少拍 1 张');
    expect(await err(o.id, [['1', '1']], { deliveredOn: addDays(today, 1) })).toContain('不能晚于今天');
    expect(await err(o.id, [['1', '1']], { deliveryType: 'site' })).toContain('被人改过');
    expect((await staff.upload(`/api/orders/${o.id}/photos`, PDF)).json().error).toContain('照片');
    // 别人传的、别的单的照片不能拿来用
    expect(await err(o.id, [['1', '1']], { photoIds: [await photo(o.id, warehouse)] })).toContain('没有传好');
    const o2 = await paid();
    expect(await err(o.id, [['1', '1']], { photoIds: [await photo(o2.id)] })).toContain('没有传好');
    expect(await stock(cable)).toBe(200);
    expect((await detail(o.id)).order.status).toBe('to_receive');
  });

  it('连点几次只算一次；两个人同时验收也不会超过采购数量', async () => {
    const o = await paid();
    const before = await stock(cable);
    const photoIds = [await photo(o.id)];
    const d = await detail(o.id);
    const body = { clientKey: 'same-key-12345', deliveredOn: today, deliveryType: 'warehouse', items: [{ itemId: d.receiving.items[0].id, received: '300', accepted: '300' }], photoIds };
    const rs = await Promise.all([1, 2, 3].map(() => staff.post(`/api/orders/${o.id}/deliveries`, body)));
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect((await staff.post(`/api/orders/${o.id}/deliveries`, body)).statusCode).toBe(200);
    expect(await stock(cable)).toBe(before + 300);
    const two = await Promise.all([receive(o.id, [['150', '150']]), receive(o.id, [['150', '150']], {}, warehouse)]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(await stock(cable)).toBe(before + 450);
  });

  it('不同的单同时入库同一种物资，库存和流水都对得上', async () => {
    const os = await Promise.all([paid(), paid(), paid(), paid()].map((p) => p));
    const before = await stock(cable);
    const rs = await Promise.all(os.map((o) => receive(o.id, [['500', '500']])));
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(await stock(cable)).toBe(before + 2000);
    const ledger = await ctx.db.selectFrom('stock_ledger').select(['change_qty', 'balance']).where('material_id', '=', cable).orderBy('id').execute();
    let sum = 0;
    for (const l of ledger) {
      sum += Number(l.change_qty);
      expect(Number(l.balance)).toBe(sum);
    }
    const docs = await ctx.db.selectFrom('stock_docs').select('doc_no').execute();
    expect(new Set(docs.map((d) => d.doc_no)).size).toBe(docs.length);
  });

  it('直发现场：自动入库，同时出库到项目，仓库数量不变；组件按块计', async () => {
    const o = await paid({ items: [line(panel, '0.7', '100'), line(gift, '0', '20')], deliveryType: 'site', address: '工地' });
    expect((await receive(o.id, [['60', '60'], ['20', '20']])).statusCode).toBe(200);
    expect(await stock(panel)).toBe(0);
    const d = await detail(o.id);
    expect(d.receiving.items[0]).toMatchObject({ unit: '块', quantity: '100', accepted: '60', awaiting: '40' });
    expect(d.receiving.deliveries[0].docs.map((k: any) => [k.type, k.no.slice(0, 2)])).toEqual([['direct_in', 'RK'], ['direct_out', 'CK']]);
    const out = await ctx.db.selectFrom('stock_docs').select('project_id').where('type', '=', 'direct_out').executeTakeFirstOrThrow();
    expect(out.project_id).toBe(project);
    // 40 块 × 550 × 0.7
    expect((await unreceived(o.id)).amount).toBe('15400.00');
  });

  it('数据库层面：库存不能小于 0，记录不能删、流水不能改', async () => {
    await expect(ctx.db.updateTable('stock').set({ quantity: '-1' }).where('material_id', '=', cable).execute()).rejects.toThrow(/ck_stock_not_negative/);
    for (const t of ['deliveries', 'delivery_items', 'order_exceptions', 'refunds', 'stock', 'stock_docs', 'stock_doc_items', 'stock_ledger', 'supplier_ratings'] as const) {
      await expect(ctx.db.deleteFrom(t).execute()).rejects.toThrow(/denied/);
    }
    await expect(ctx.db.updateTable('stock_ledger').set({ balance: '1' }).execute()).rejects.toThrow(/denied/);
    await expect(ctx.db.updateTable('delivery_items').set({ received: '1' }).execute()).rejects.toThrow(/denied/);
  });
});

describe('不合格和缺货', () => {
  it('不合格的自动生成异常；换货的补到、合格以后自动处理完', async () => {
    const o = await paid();
    await receive(o.id, [['300', '280']]);
    let d = await detail(o.id);
    let x = d.receiving.exceptions[0];
    expect(x).toMatchObject({ type: 'rejected', quantity: '20', note: '外皮破损', method: null, closed: false });
    // 还没定怎么处理的 20 米先不能收
    expect(d.receiving.items[0]).toMatchObject({ accepted: '280', awaiting: '200' });
    for (const c of [buyer, staff]) expect((await c.get('/api/todos')).json().items.some((t: any) => t.key === `exception_${x.id}` && t.title.includes('电缆 20 米'))).toBe(true);
    expect((await setMethod(o.id, x.id, 'exchange', warehouse)).statusCode).toBe(403);
    expect((await setMethod(o.id, x.id, 'exchange', finance)).statusCode).toBe(403);
    expect((await setMethod(o.id, x.id, 'exchange', buyer)).statusCode).toBe(200);
    expect((await detail(o.id)).receiving.items[0].awaiting).toBe('220');
    await receive(o.id, [['200', '200']]);
    d = await detail(o.id);
    expect(d.order.status).toBe('partial');
    expect(d.receiving.exceptions[0]).toMatchObject({ closed: false, left: '20' });
    // 换来的又有 5 米不合格
    await receive(o.id, [['20', '15']]);
    d = await detail(o.id);
    x = d.receiving.exceptions;
    expect(x.map((e: any) => [e.quantity, e.closed])).toEqual([['20', true], ['5', false]]);
    await setMethod(o.id, x[1].id, 'resend');
    await receive(o.id, [['5', '5']]);
    d = await detail(o.id);
    expect(d.order.status).toBe('to_invoice');
    expect(d.receiving.exceptions.every((e: any) => e.closed)).toBe(true);
    expect(d.can.receive).toBe(false);
    expect((await receive(o.id, [['1', '1']], { photoIds: [1] })).json().error).toContain('待补发票');
  });

  it('缺货退款：财务登记金额、日期、凭证以后才算处理完，然后发票传齐才完成', async () => {
    const o = await paid({ discount: '53' });
    // 500 米 5000 元，优惠 53，运费 300
    expect((await unreceived(o.id)).amount).toBe('4947.00');
    await receive(o.id, [['400', '390']]);
    expect((await unreceived(o.id)).amount).toBe('989.40');
    const d0 = await detail(o.id);
    const item = d0.receiving.items[0];
    const short = (quantity: string, method: string | null, c = staff) => c.post(`/api/orders/${o.id}/shortages`, { items: [{ itemId: item.id, quantity }], note: '厂家没货了', method });
    expect((await short('100', 'refund', finance)).statusCode).toBe(403);
    expect((await short('100', 'exchange')).json().error).toContain('补货或退款');
    expect((await short('101', 'refund')).json().error).toContain('只剩 100 米');
    expect((await short('100', 'refund')).statusCode).toBe(200);
    expect((await unreceived(o.id))).toBeUndefined();
    let d = await detail(o.id);
    const [bad, lack] = d.receiving.exceptions;
    await setMethod(o.id, bad.id, 'refund');
    d = await detail(o.id);
    expect(d.order.status).toBe('partial');
    expect(d.receiving.exceptions.map((x: any) => [x.typeLabel, x.refundDue, x.amount])).toEqual([['不合格', true, '98.94'], ['数量不足', true, '989.40']]);
    expect((await finance.get('/api/todos')).json().items.some((t: any) => t.key === `refund_${o.no}`)).toBe(true);

    const ids = [bad.id, lack.id];
    for (const c of [staff, buyer, gm, admin]) expect((await refund(o.id, ids, '1088.34', c)).statusCode).toBe(403);
    expect((await refund(o.id, ids, '0')).json().error).toContain('大于 0');
    expect((await refund(o.id, ids, '5247.01')).json().error).toContain('不能超过');
    expect((await finance.post(`/api/orders/${o.id}/refunds`, { exceptionIds: ids, amount: '1', refundedOn: today, fileIds: [] })).json().error).toContain('退款凭证');
    const both = await Promise.all([refund(o.id, ids, '1088.34'), refund(o.id, ids, '1088.34')]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    d = await detail(o.id);
    expect(d.order.status).toBe('to_invoice');
    expect(d.receiving.refunds).toHaveLength(1);
    // 凭证上有账号：提交人和仓管看不到
    expect(d.receiving.refunds[0]).toMatchObject({ amount: '1088.34', files: null, fileCount: 1 });
    const fid = (await detail(o.id, finance)).receiving.refunds[0].files[0].id;
    for (const [c, code] of [[finance, 200], [gm, 200], [admin, 200], [staff, 404], [buyer, 404], [warehouse, 404]] as const) expect((await c.get(`/api/attachments/${fid}`)).statusCode).toBe(code);

    // 登记错了：作废重来，单据退回
    expect((await finance.post(`/api/orders/${o.id}/refunds/${d.receiving.refunds[0].id}/void`, { reason: '金额写错' })).statusCode).toBe(200);
    expect((await detail(o.id)).order.status).toBe('partial');
    expect((await refund(o.id, [bad.id], '98.94')).statusCode).toBe(200);
    expect((await refund(o.id, [lack.id], '989.40')).statusCode).toBe(200);

    expect((await staff.post(`/api/orders/${o.id}/invoices/complete`, { complete: true })).json().error).toBe('还没有上传发票');
    expect((await warehouse.upload(`/api/orders/${o.id}/invoices`, PDF)).statusCode).toBe(403);
    const inv = await invoice(o.id, finance);
    d = await detail(o.id);
    expect(d.order.status).toBe('done');
    expect(d.receiving).toMatchObject({ invoiceCount: 1, invoiceDone: { by: '财务' } });
    // 发票上有供应商账号，仓管只看到张数
    expect((await detail(o.id, warehouse)).receiving).toMatchObject({ invoices: null, invoiceCount: 1 });
    expect((await warehouse.get(`/api/attachments/${inv}`)).statusCode).toBe(404);
    expect((await buyer.get(`/api/attachments/${inv}`)).statusCode).toBe(200);
    // 照片能看单的都能看，看不了单的看不了
    const ph = d.receiving.deliveries[0].photos[0].id;
    expect((await warehouse.get(`/api/attachments/${ph}`)).statusCode).toBe(200);
    expect((await other.get(`/api/attachments/${ph}`)).statusCode).toBe(404);
    // 唯一一张发票作废了，单据退回待补发票
    expect((await buyer.post(`/api/orders/${o.id}/invoices/${inv}/void`)).statusCode).toBe(200);
    d = await detail(o.id);
    expect(d.order.status).toBe('to_invoice');
    expect(d.receiving.invoiceDone).toBeNull();
  });

  it('补货一直不来，可以改成退款；补了一半的不能改，剩下的登记数量不足', async () => {
    const o = await paid();
    const item = (await detail(o.id)).receiving.items[0].id;
    const short = (quantity: string, method: string | null) => staff.post(`/api/orders/${o.id}/shortages`, { items: [{ itemId: item, quantity }], note: '', method });
    expect((await short('500', 'resend')).statusCode).toBe(200);
    let d = await detail(o.id, finance);
    expect(d.order.status).toBe('to_receive');
    expect(d.can.voidPayment).toBe(false);
    expect((await finance.post(`/api/orders/${o.id}/payment/void`, { reason: '错' })).json().error).toContain('到货异常');
    expect((await short('10', 'refund')).json().error).toContain('改成退款');
    const x = d.receiving.exceptions[0].id;
    await receive(o.id, [['200', '200']]);
    expect((await setMethod(o.id, x, 'refund')).json().error).toContain('补了一部分');
    expect((await short('300', 'refund')).statusCode).toBe(200);
    d = await detail(o.id);
    expect(d.receiving.exceptions.map((e: any) => [e.method, e.quantity, e.closed])).toEqual([['resend', '500', true], ['refund', '300', false]]);
    // 没登记退款之前还可以改主意
    expect((await setMethod(o.id, d.receiving.exceptions[1].id, 'resend')).statusCode).toBe(200);
    expect((await detail(o.id)).receiving.items[0].awaiting).toBe('300');
  });

  it('一件都没到、全部退款：没有发票可传，直接完成；赠送的不用财务登记退款', async () => {
    const o = await paid({ items: [line(cable, '10', '50'), line(gift, '0', '5')], freight: '0' });
    const items = (await detail(o.id)).receiving.items;
    expect((await staff.post(`/api/orders/${o.id}/shortages`, { items: items.map((i: any) => ({ itemId: i.id, quantity: i.quantity })), note: '', method: 'refund' })).statusCode).toBe(200);
    const xs = (await detail(o.id)).receiving.exceptions;
    expect(xs.map((x: any) => x.closed)).toEqual([false, true]);
    expect((await refund(o.id, [xs[0].id], '500')).statusCode).toBe(200);
    expect((await detail(o.id)).order.status).toBe('done');
  });
});

describe('作废验收', () => {
  it('库存退出来，异常跟着作废，数量重新算；已经领走的不能作废', async () => {
    const o = await paid();
    const before = await stock(cable);
    await receive(o.id, [['300', '290']]);
    let d = await detail(o.id);
    await setMethod(o.id, d.receiving.exceptions[0].id, 'refund');
    await refund(o.id, [d.receiving.exceptions[0].id], '100');
    const did = d.receiving.deliveries[0].id;
    const cancel = (c = staff, reason = '数错了') => c.post(`/api/orders/${o.id}/deliveries/${did}/void`, { reason });
    expect((await cancel(buyer)).statusCode).toBe(403);
    expect((await cancel(staff, ' ')).json().error).toContain('请写明');
    expect((await cancel()).json().error).toContain('先让财务作废');
    d = await detail(o.id);
    await finance.post(`/api/orders/${o.id}/refunds/${d.receiving.refunds[0].id}/void`, { reason: '重来' });
    const now = await stock(cable);
    await ctx.db.updateTable('stock').set({ quantity: '100' }).where('material_id', '=', cable).execute();
    expect((await cancel()).json().error).toContain('只剩 100 米');
    await ctx.db.updateTable('stock').set({ quantity: String(now) }).where('material_id', '=', cable).execute();
    const rs = await Promise.all([cancel(), cancel(warehouse)]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await stock(cable)).toBe(before);
    d = await detail(o.id);
    expect(d.order.status).toBe('to_receive');
    expect(d.receiving.exceptions).toEqual([]);
    expect(d.receiving.items[0]).toMatchObject({ accepted: '0', awaiting: '500' });
    expect(d.receiving.deliveries[0].voided).toMatchObject({ reason: '数错了' });
    await receive(o.id, [['500', '500']]);
    expect((await detail(o.id)).receiving.deliveries[1].batchNo).toBe(2);
  });

  it('先合并物资再作废，从合并后的那条里减；合并时库存一起过去', async () => {
    const mat = async (name: string) => (await staff.post('/api/materials', { name, spec: '', category: '其他', priceUnit: '个' })).json().id as number;
    const [a, b] = [await mat('线夹A'), await mat('线夹B')];
    const o = await paid({ items: [line(a, '1', '30')] });
    await receive(o.id, [['30', '30']]);
    const unit = { name: '线夹A', spec: '', category: '其他', priceUnit: '个', stockUnit: '袋', unitsPerStock: '10', aliases: [], lowStock: '' };
    expect((await buyer.put(`/api/materials/${a}`, unit)).json().error).toContain('仓库里还有');
    expect((await admin.post(`/api/materials/${a}/merge`, { intoId: b })).statusCode).toBe(200);
    expect([await stock(a), await stock(b)]).toEqual([0, 30]);
    const d = await detail(o.id);
    expect((await staff.post(`/api/orders/${o.id}/deliveries/${d.receiving.deliveries[0].id}/void`, { reason: '错' })).statusCode).toBe(200);
    expect(await stock(b)).toBe(0);
    // 货没到齐的单在用，也不能改库存单位
    expect((await buyer.put(`/api/materials/${b}`, { ...unit, name: '线夹B' })).json().error).toContain(o.no);
  });
});

describe('列表、待办、评分、提醒', () => {
  it('待验收列表：员工只看自己的，仓管看全部；超期、有异常有标记', async () => {
    const o = await paid({ items: [line(cable, '10', '7')] });
    await ctx.db.updateTable('purchase_orders').set({ expected_on: addDays(today, -4) }).where('id', '=', o.id).execute();
    const mine = (await staff.get('/api/orders/receiving?limit=100')).json();
    expect(mine.all).toBe(false);
    expect(mine.items[0]).toMatchObject({ id: o.id, overdueDays: 4, mine: true });
    expect((await other.get('/api/orders/receiving')).json().total).toBe(0);
    expect((await warehouse.get(`/api/orders/receiving?q=${o.no}`)).json()).toMatchObject({ all: true, total: 1, items: [{ mine: false }] });
    expect((await gm.get('/api/todos')).json().items.find((t: any) => t.key === 'overdue_orders').title).toContain('到货超期');
    expect((await staff.get('/api/todos')).json().items.find((t: any) => t.key === 'receive_orders')).toMatchObject({ link: '/receive', level: 'warn' });
    await receive(o.id, [['7', '6']]);
    const row = (await staff.get(`/api/orders?q=${o.no}`)).json().items[0];
    // 只差处理异常，不算没到货
    expect(row).toMatchObject({ exception: true, overdueDays: 0, status: 'partial' });
  });

  it('完成以后只有提交人能评一次', async () => {
    const o = await paid();
    expect((await staff.post(`/api/orders/${o.id}/rating`, { stars: 5 })).statusCode).toBe(409);
    await receive(o.id, [['500', '500']]);
    await invoice(o.id);
    expect((await staff.get('/api/todos')).json().items.some((t: any) => t.key === `rate_${o.id}`)).toBe(true);
    expect((await buyer.post(`/api/orders/${o.id}/rating`, { stars: 5 })).statusCode).toBe(403);
    expect((await staff.post(`/api/orders/${o.id}/rating`, { stars: 6 })).statusCode).toBe(400);
    expect((await staff.post(`/api/orders/${o.id}/rating`, { stars: 4, comment: '送得快' })).statusCode).toBe(200);
    expect((await staff.post(`/api/orders/${o.id}/rating`, { stars: 1 })).statusCode).toBe(409);
    expect((await detail(o.id)).receiving.rating).toMatchObject({ stars: 4, comment: '送得快' });
    expect((await staff.get('/api/todos')).json().items.some((t: any) => t.key === `rate_${o.id}`)).toBe(false);
  });

  it('到货超期：第二天上午推给采购员和总经理，之后每 3 天一次；到齐就不推', async () => {
    const o = await paid({ items: [line(cable, '10', '9')] });
    await ctx.db.updateTable('users').set({ push_mode: 'owner' }).where('name', 'in', ['采购', '马总', '李四', '财务']).execute();
    const D = addDays(today, 100);
    await ctx.db.updateTable('purchase_orders').set({ expected_on: D }).where('id', '=', o.id).execute();
    await ctx.db.updateTable('purchase_orders').set({ expected_on: addDays(today, 400) }).where('id', '!=', o.id).execute();
    const at = (days: number, hour: number) => new Date(Date.parse(addDays(D, days) + 'T00:00:00Z') + (hour - 8) * 3600_000);
    const count = async () => (await ctx.db.selectFrom('notify_messages').select('title').where('order_id', '=', o.id).where('event', '=', 'overdue').orderBy('id').execute()).map((m) => m.title);
    await enqueueOverdue(ctx.db, at(0, 12));
    await enqueueOverdue(ctx.db, at(1, 8));
    expect(await count()).toHaveLength(0);
    await enqueueOverdue(ctx.db, at(1, 9));
    await enqueueOverdue(ctx.db, at(1, 10));
    await enqueueOverdue(ctx.db, at(3, 10));
    let titles = await count();
    expect(titles).toHaveLength(2);
    expect(titles[0]).toBe(`到货超期｜电缆 9 米｜A 厂房｜已超 1 天｜单号 ${o.no}`);
    await enqueueOverdue(ctx.db, at(4, 9));
    titles = await count();
    expect(titles).toHaveLength(4);
    expect(titles[3]).toContain('已超 4 天');
    await receive(o.id, [['9', '9']]);
    await enqueueOverdue(ctx.db, at(7, 9));
    expect(await count()).toHaveLength(4);

    // 发票：每周一上午一次，只给提交人
    const monday = Array.from({ length: 7 }, (_, n) => addDays(today, n)).find((d) => new Date(d + 'T00:00:00Z').getUTCDay() === 1)!;
    const bj = (d: string, h: number) => new Date(Date.parse(d + 'T00:00:00Z') + (h - 8) * 3600_000);
    const invoices = async () => ctx.db.selectFrom('notify_messages').select(['title', 'user_id']).where('order_id', '=', o.id).where('event', '=', 'invoice').execute();
    await enqueueInvoiceReminders(ctx.db, bj(addDays(monday, 1), 10));
    await enqueueInvoiceReminders(ctx.db, bj(monday, 8));
    expect(await invoices()).toHaveLength(0);
    await enqueueInvoiceReminders(ctx.db, bj(monday, 9));
    await enqueueInvoiceReminders(ctx.db, bj(monday, 11));
    expect((await invoices()).map((m) => m.title)).toEqual([`待传发票｜单号 ${o.no}｜A 厂房`]);
    await enqueueInvoiceReminders(ctx.db, bj(addDays(monday, 7), 9));
    expect(await invoices()).toHaveLength(1 + 1);
  });
});
