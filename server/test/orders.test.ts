import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { change, lineAmount } from '../src/orders/service.js';
import { toScaled } from '../src/lib/decimal.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

const files = new Map<string, Buffer>();
const memory: FileStorage = {
  async put(k, b) {
    files.set(k, b);
  },
  async get(k) {
    return files.get(k)!;
  },
};
let ctx: Ctx;
let admin: Client, buyer: Client, gm: Client, finance: Client, wh: Client, staff: Client, other: Client, gmStaff: Client;
let project = 0, project2 = 0, supplier = 0, oldSupplier = 0, cable = 0, panel = 0;
let seq = 0;
const key = () => `testkey-${++seq}`;
const later = addDays(todayCN(), 10);

beforeAll(async () => {
  ctx = await setup({}, memory);
  const people: Array<[string, string, string[]]> = [
    ['管理员', '13800000001', ['admin']],
    ['采购', '13800000002', ['buyer']],
    ['总经理', '13800000003', ['gm']],
    ['财务', '13800000004', ['finance']],
    ['仓管', '13800000006', ['warehouse']],
    ['李四', '13800000005', []],
    ['王五', '13800000007', []],
    ['后来当总经理', '13800000008', []],
  ];
  const cs: Client[] = [];
  for (const [name, phone, roles] of people) {
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, wh, staff, other, gmStaff] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房屋顶' })).json().id;
  project2 = (await gm.post('/api/projects', { name: 'B 厂房屋顶' })).json().id;
  supplier = (await staff.post('/api/suppliers', { name: '新来的电缆公司', contact: '王', phone: '13900000001' })).json().id;
  cable = (await staff.post('/api/materials', { name: '电力电缆', spec: 'YJV22-3×95', category: '电缆', priceUnit: '米' })).json().id;
  panel = (await staff.post('/api/materials', { name: '单晶组件', spec: '550W', category: '组件', priceUnit: 'W', stockUnit: '块', unitsPerStock: '550' })).json().id;
  oldSupplier = (await staff.post('/api/suppliers', { name: '老供应商', contact: '王', phone: '13900000002' })).json().id;
  await ctx.db.updateTable('suppliers').set({ status: 'normal', approved_at: new Date() }).where('id', '=', oldSupplier).execute();
});
afterAll(() => ctx.close());

const item = (materialId: number, unitPrice: string, quantity: string) => ({ materialId, unitPrice, quantity, unitKey: '' });
const content = (over: Record<string, unknown> = {}) => ({
  projectId: project,
  supplierId: oldSupplier,
  items: [item(cable, '55.90', '1000')],
  freight: '0',
  expectedOn: later,
  deliveryType: 'warehouse',
  address: '',
  receiver: '张三',
  remark: '',
  urgent: false,
  urgentReason: '',
  ...over,
});
async function draft(c: Client, over = {}) {
  const r = await c.post('/api/orders', { clientKey: key(), content: content(over) });
  expect(r.statusCode).toBe(200);
  return r.json() as { id: number; rev: number };
}
async function submit(c: Client, over = {}) {
  const d = await draft(c, over);
  const r = await c.post(`/api/orders/${d.id}/submit`, { rev: d.rev, content: content(over), confirmDuplicate: true });
  expect(r.body).toContain('orderNo');
  return { id: d.id, no: r.json().orderNo as string };
}
const get = async (c: Client, id: number | string) => (await c.get(`/api/orders/${id}`)).json();
const approve = (id: number, version = 1, c = gm) => c.post(`/api/orders/${id}/approve`, { version });

describe('金额和涨跌', () => {
  it('全程整数，四舍五入到分', () => {
    const a = (p: string, q: string, f: string) => lineAmount(toScaled(p, 6)!, toScaled(q, 3)!, toScaled(f, 6)!);
    expect(a('58.20', '1000', '1')).toBe(5820000n);
    expect(a('0.8523', '100', '550')).toBe(4687650n);
    expect(a('0.005', '1', '1')).toBe(1n);
    expect(a('0.0049', '1', '1')).toBe(0n);
    expect(a('1.005', '1', '1')).toBe(101n);
  });
  it('涨幅刚好 10% 不算超过', () => {
    expect(change('58.20', '55.90')).toEqual({ diff: '+2.30', pct: '+4.1', over: false });
    expect(change('110', '100').over).toBe(false);
    expect(change('110.000001', '100').over).toBe(true);
    expect(change('90', '100')).toEqual({ diff: '-10.00', pct: '-10.0', over: false });
    expect(change('1', '1')).toEqual({ diff: '0.00', pct: '0.0', over: false });
  });
});

describe('项目', () => {
  it('谁能加、不能重名、结束后填单选不到、仓库备货不能结束', async () => {
    expect((await staff.post('/api/projects', { name: 'x' })).statusCode).toBe(403);
    expect((await finance.post('/api/projects', { name: 'x' })).statusCode).toBe(403);
    expect((await admin.post('/api/projects', { name: ' A厂房 屋顶' })).statusCode).toBe(409);
    const list = (await staff.get('/api/projects')).json();
    expect(list.canManage).toBe(false);
    const stock = list.items.find((p: any) => p.isStock);
    expect(stock.name).toBe('仓库备货');
    expect((await admin.post(`/api/projects/${stock.id}/end`)).statusCode).toBe(400);
    const id = (await admin.post('/api/projects', { name: '要结束的' })).json().id;
    expect((await staff.post(`/api/projects/${id}/end`)).statusCode).toBe(403);
    await buyer.post(`/api/projects/${id}/end`);
    expect((await staff.get('/api/projects')).json().items.some((p: any) => p.id === id)).toBe(false);
    const d = await draft(staff, { projectId: id });
    const r = await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content({ projectId: id }) });
    expect(r.json().error).toContain('已经结束');
    await staff.post(`/api/orders/${d.id}/delete`);
  });
});

describe('草稿', () => {
  it('没填完也能存；重复新建只有一张；别人看不到；别处改过不会互相覆盖', async () => {
    const k = key();
    const empty = content({ projectId: null, supplierId: null, items: [], expectedOn: null, receiver: '' });
    const [a, b] = await Promise.all([staff.post('/api/orders', { clientKey: k, content: empty }), staff.post('/api/orders', { clientKey: k, content: empty })]);
    expect(a.json().id).toBe(b.json().id);
    const id = a.json().id;
    const s = await staff.put(`/api/orders/${id}`, { rev: 1, content: content({ items: [item(panel, '0.85', '')] }) });
    expect(s.json().rev).toBe(2);
    expect((await staff.put(`/api/orders/${id}`, { rev: 1, content: empty })).statusCode).toBe(409);
    for (const c of [gm, buyer, admin, other]) {
      expect((await c.get(`/api/orders/${id}`)).statusCode).toBe(404);
      expect((await c.put(`/api/orders/${id}`, { rev: 2, content: empty })).statusCode).toBe(404);
    }
    const d = await get(staff, id);
    expect(d).toMatchObject({ order: { status: 'draft', orderNo: null }, can: { edit: true, handoff: true, remove: true, void: false } });
    expect(d.items[0]).toMatchObject({ name: '单晶组件', stockUnit: '块', amount: null });
    expect(d.content.items[0].unitKey).toBe('W|块|550');
    expect((await staff.get('/api/orders')).json().items[0].id).toBe(id);
    expect((await admin.get('/api/orders?scope=all')).json().items.some((o: any) => o.id === id)).toBe(false);
    expect((await staff.post(`/api/orders/${id}/delete`)).statusCode).toBe(200);
    expect((await staff.get(`/api/orders/${id}`)).statusCode).toBe(404);
  });
});

describe('提交前检查', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['没选项目', { projectId: null }, '项目'],
    ['没选供应商', { supplierId: null }, '供应商'],
    ['没有物资', { items: [] }, '至少选一种'],
    ['没单价', () => ({ items: [item(cable, '', '1')] }), '单价'] as any,
    ['运费乱填', { freight: 'abc' }, '运费'],
    ['运费负数', { freight: '-5' }, '运费'],
    ['优惠乱填', { discount: 'abc' }, '优惠'],
    ['优惠负数', { discount: '-5' }, '优惠'],
    ['优惠超过物资的钱', () => ({ items: [item(cable, '10', '1')], freight: '5', discount: '10.01' }), '优惠比物资'] as any,
    ['总金额是 0', () => ({ items: [item(cable, '0', '1')] }), '总金额是 0'] as any,
    ['单价负数', () => ({ items: [item(cable, '-1', '1')] }), '单价'] as any,
    ['没到货日', { expectedOn: null }, '到货日'],
    ['到货日过了', { expectedOn: addDays(todayCN(), -1) }, '已经过了'],
    ['现场没地点', { deliveryType: 'site' }, '收货地点'],
    ['没收货人', { receiver: ' ' }, '收货人'],
    ['加急没原因', { urgent: true }, '原因'],
  ];
  it.each(cases)('%s', async (_n, over, msg) => {
    const o = typeof over === 'function' ? (over as any)() : over;
    const d = await draft(staff, o);
    const r = await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content(o) });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain(msg);
    expect((await get(staff, d.id)).order.status).toBe('draft');
    await staff.post(`/api/orders/${d.id}/delete`);
  });
  it('数量、单价格式，同一种物资两行，单位被改过', async () => {
    const d = await draft(staff);
    const tryItems = async (items: unknown[]) => (await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content({ items }) })).json().error as string;
    expect(await tryItems([item(cable, '1', '0')])).toContain('大于 0');
    expect(await tryItems([item(cable, '1', '1.2345')])).toContain('3 位小数');
    expect(await tryItems([item(cable, '1.1234567', '1')])).toContain('6 位小数');
    expect(await tryItems([item(cable, '0.001', '1')])).toContain('1 分钱');
    expect(await tryItems([item(cable, '1', '1'), item(cable, '2', '1')])).toContain('同一种物资');
    expect(await tryItems([item(999999, '1', '1')])).toContain('找不到');
    expect(await tryItems([item(cable, '99999999', '999999999')])).toContain('太大');
    expect(await tryItems([item(panel, '0.000001', '999999999999')])).toContain('太大');
    expect(await tryItems([{ ...item(panel, '1', '1'), unitKey: 'W|块|540' }])).toContain('刚刚被改过');
    await staff.post(`/api/orders/${d.id}/delete`);
  });
  it('暂停、拉黑的供应商不能用', async () => {
    const id = (await staff.post('/api/suppliers', { name: '坏供应商', contact: '王', phone: '13900000003' })).json().id;
    await admin.post(`/api/suppliers/${id}/status`, { status: 'blacklisted', reason: '质量差' });
    const d = await draft(staff, { supplierId: id });
    expect((await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content({ supplierId: id }) })).json().error).toContain('黑名单');
    await staff.post(`/api/orders/${d.id}/delete`);
  });
});

describe('提交、审批、价格历史', () => {
  let first: { id: number; no: string };
  it('提交后生成单号，金额由服务器算，新供应商标出来，记住上次的选择', async () => {
    first = await submit(staff, { supplierId: supplier, items: [item(cable, '55.90', '1000'), item(panel, '0.8523', '100')], freight: '12.5', deliveryType: 'site', address: '工地东门' });
    expect(first.no).toMatch(new RegExp(`^CG${todayCN().replaceAll('-', '')}-\\d{2}$`));
    const d = await get(gm, first.no);
    expect(d.order).toMatchObject({ status: 'pending', total: '102789.00', freight: '12.50', creator: '李四' });
    expect(d.items.map((i: any) => [i.amount, i.compare])).toEqual([['55900.00', null], ['46876.50', null]]);
    expect(d.flags).toMatchObject({ newSupplier: true, overRise: false });
    expect(d.can).toMatchObject({ approve: true, edit: false });
    expect((await staff.get('/api/orders/form')).json()).toMatchObject({ prefs: { project: { id: project }, deliveryType: 'site', address: '工地东门', receiver: '张三' }, suppliers: [{ id: supplier }] });
    // 待审批的不算历史价格
    expect((await staff.get(`/api/materials/${cable}`)).json().prices).toEqual([]);
  });
  it('谁能看、谁能批', async () => {
    for (const c of [buyer, finance, admin, staff]) expect((await c.get(`/api/orders/${first.id}`)).statusCode).toBe(200);
    for (const c of [other, wh]) expect((await c.get(`/api/orders/${first.id}`)).statusCode).toBe(404);
    expect((await other.get('/api/orders?scope=all')).statusCode).toBe(403);
    expect((await wh.get('/api/orders?scope=all')).json().total).toBe(0);
    for (const c of [staff, buyer, finance]) {
      expect((await approve(first.id, 1, c)).statusCode).toBe(403);
      expect((await c.post('/api/orders/batch-approve', { items: [{ id: first.id, version: 1 }] })).statusCode).toBe(403);
      expect((await c.get('/api/orders/pending')).statusCode).toBe(403);
      expect((await c.post(`/api/orders/${first.id}/reject`, { version: 1, reason: 'x' })).statusCode).toBe(403);
    }
    expect((await gm.get('/api/todos')).json().items[0]).toMatchObject({ link: '/approvals', title: '1 张单等你审批' });
  });
  it('新供应商不能批量批准；单张批准后供应商转正，连点只算一次', async () => {
    const list = (await gm.get('/api/orders/pending')).json().items;
    expect(list[0]).toMatchObject({ id: first.id, batch: false, flags: { newSupplier: true } });
    const b = (await gm.post('/api/orders/batch-approve', { items: [{ id: first.id, version: 1 }] })).json();
    expect(b).toMatchObject({ approved: 0, failed: [{ error: expect.stringContaining('新供应商') }] });
    const codes = (await Promise.all([approve(first.id), approve(first.id)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    expect((await staff.get(`/api/suppliers/${supplier}`)).json().supplier.status).toBe('normal');
    const d = await get(staff, first.id);
    expect(d.order).toMatchObject({ status: 'to_pay', approver: '总经理' });
    expect(d.logs.map((l: any) => l.label)).toEqual(['批准', '提交审批']);
    const rec = await ctx.db.selectFrom('order_approvals').selectAll().where('order_id', '=', first.id).execute();
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ action: 'approve', snapshot: { total: '102789.00' } });
  });
  it('批准后进入历史价格，组件的数量按计价单位', async () => {
    const m = (await other.get(`/api/materials/${panel}`)).json();
    expect(m.prices[0]).toMatchObject({ date: todayCN(), unitPrice: '0.8523', quantity: '55000', project: 'A 厂房屋顶', supplier: '新来的电缆公司' });
    expect(m.material.priceUnitLocked).toBe(true);
    expect((await other.get('/api/materials?q=dldl')).json().items[0].lastPrice).toBe('55.90');
    expect((await buyer.get(`/api/suppliers/${supplier}`)).json().prices).toHaveLength(2);
    const put = await buyer.put(`/api/materials/${panel}`, { name: '单晶组件', spec: '550W', category: '组件', priceUnit: '块', aliases: [] });
    expect(put.json().error).toContain('计价单位不能再改');
    expect((await staff.get(`/api/orders/compare?ids=${cable},${panel}`)).json().items[cable]).toMatchObject({ last: '55.90', min: '55.90', avg: '55.90', count: 1, lastSupplier: '新来的电缆公司' });
  });
  it('批准后锁定：不能改、不能再提交', async () => {
    const o = (await get(staff, first.id)).order;
    expect((await staff.put(`/api/orders/${first.id}`, { rev: o.rev, content: content() })).statusCode).toBe(409);
    expect((await staff.post(`/api/orders/${first.id}/submit`, { rev: o.rev, content: content() })).statusCode).toBe(409);
    expect((await gm.post(`/api/orders/${first.id}/reject`, { version: 1, reason: 'x' })).statusCode).toBe(409);
  });
  it('7 天内买过同样的，提醒一次；确认后能提交', async () => {
    const d = await draft(other);
    const r = await other.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content() });
    expect(r.statusCode).toBe(409);
    expect(r.json().duplicates).toEqual([{ date: todayCN(), user: '李四', material: '电力电缆 YJV22-3×95', quantity: '1000 米' }]);
    expect((await other.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content(), confirmDuplicate: true })).statusCode).toBe(200);
    const d2 = await draft(other, { projectId: project2 });
    expect((await other.post(`/api/orders/${d2.id}/submit`, { rev: 1, content: content({ projectId: project2 }) })).statusCode).toBe(200);
  });
  it('涨价超过 10% 和加急的不能批量，普通的可以；一张失败不影响别的', async () => {
    const rise = await submit(staff, { items: [item(cable, '61.50', '10')] });
    const urgent = await submit(staff, { items: [item(cable, '50', '10')], urgent: true, urgentReason: '周一开工' });
    const list = (await gm.get('/api/orders/pending')).json().items;
    expect(list[0]).toMatchObject({ id: urgent.id, batch: false });
    expect(list.find((x: any) => x.id === rise.id)).toMatchObject({ batch: false, flags: { overRise: true, maxPct: '+10.0' } });
    const ok = list.filter((x: any) => x.batch);
    expect(ok).toHaveLength(2);
    const r = (await gm.post('/api/orders/batch-approve', { items: [...ok, { id: rise.id, version: 1 }, { id: urgent.id, version: 1 }, { id: 999999, version: 1 }].map((x) => ({ id: x.id, version: x.version })) })).json();
    expect(r.approved).toBe(2);
    expect(r.failed.map((f: any) => f.id)).toEqual([rise.id, urgent.id, 999999]);
    expect((await approve(rise.id)).statusCode).toBe(200);
    const d = await get(staff, rise.id);
    expect(d.items[0].compare).toMatchObject({ last: '55.90' });
    expect(d.items[0].change).toMatchObject({ over: true });
    expect((await approve(urgent.id)).statusCode).toBe(200);
  });
  it('驳回要写原因；改完重新提交是新的一版，旧版本批不了', async () => {
    const o = await submit(staff);
    expect((await gm.post(`/api/orders/${o.id}/reject`, { version: 1, reason: ' ' })).statusCode).toBe(400);
    expect((await gm.post(`/api/orders/${o.id}/reject`, { version: 1, reason: '太贵' })).statusCode).toBe(200);
    let d = await get(staff, o.id);
    expect(d).toMatchObject({ order: { status: 'rejected', rejectReason: '太贵' }, can: { edit: true, void: true, remove: false }, content: { items: [{ unitPrice: '55.90', quantity: '1000' }] } });
    expect((await staff.get('/api/todos')).json().items[0]).toMatchObject({ title: expect.stringContaining('被驳回'), link: `/o/${o.no}` });
    expect((await other.get(`/api/orders/${o.id}`)).statusCode).toBe(404);
    expect((await get(buyer, o.id)).can.edit).toBe(false);
    expect((await staff.post(`/api/orders/${o.id}/delete`)).statusCode).toBe(400);
    const c = content({ items: [item(cable, '54', '1000')] });
    const r = await staff.post(`/api/orders/${o.id}/submit`, { rev: d.order.rev, content: c, confirmDuplicate: true });
    expect(r.json().orderNo).toBe(o.no);
    expect((await approve(o.id, 1)).statusCode).toBe(409);
    expect((await approve(o.id, 2)).statusCode).toBe(200);
    d = await get(staff, o.id);
    expect(d.order.total).toBe('54000.00');
    // 每一版的内容都留着
    expect((await ctx.db.selectFrom('purchase_order_items').select(['version', 'unit_price']).where('order_id', '=', o.id).orderBy('version').execute()).map((x) => x.unit_price)).toEqual(['55.900000', '54.000000']);
  });
  it('撤回修改后价格不再算历史，重新批准后再算', async () => {
    const o = await submit(other, { items: [item(cable, '77', '1')] });
    await approve(o.id);
    const last = async () => (await staff.get('/api/materials?q=dldl')).json().items[0].lastPrice;
    expect(await last()).toBe('77.00');
    expect((await staff.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(404);
    expect((await finance.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(403);
    expect((await buyer.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(200);
    expect(await last()).toBe('54.00');
    const d = await get(buyer, o.id);
    expect(d).toMatchObject({ order: { status: 'revising', approver: null }, can: { edit: true } });
    const c = content({ items: [item(cable, '60', '1')] });
    expect((await buyer.post(`/api/orders/${o.id}/submit`, { rev: d.order.rev, content: c, confirmDuplicate: true })).statusCode).toBe(200);
    expect((await approve(o.id, 2)).statusCode).toBe(200);
    expect(await last()).toBe('60.00');
  });
  it('还没审批的可以撤回：只有提交的人能撤，撤回后旧版本批不了', async () => {
    const o = await submit(staff);
    for (const c of [buyer, finance, admin, gm]) expect((await c.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(403);
    expect((await get(buyer, o.id)).can.revise).toBe(false);
    expect((await get(staff, o.id)).can.revise).toBe(true);
    expect((await staff.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(200);
    expect((await staff.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(409);
    expect((await approve(o.id)).statusCode).toBe(409);
    expect((await gm.post(`/api/orders/${o.id}/reject`, { version: 1, reason: 'x' })).statusCode).toBe(409);
    expect((await gm.get('/api/orders/pending')).json().items.some((x: any) => x.id === o.id)).toBe(false);
    const d = await get(staff, o.id);
    expect(d).toMatchObject({ order: { status: 'revising' }, can: { edit: true }, content: { items: [{ unitPrice: '55.90' }] } });
    expect(d.logs[0].label).toBe('撤回（还没审批）');
    expect((await staff.post(`/api/orders/${o.id}/submit`, { rev: d.order.rev, content: content(), confirmDuplicate: true })).json().orderNo).toBe(o.no);
    // 撤回和批准同时发生，只有一个成功
    const codes = (await Promise.all([staff.post(`/api/orders/${o.id}/revise`), approve(o.id, 2)])).map((r) => r.statusCode);
    expect(codes).toContain(200);
    expect(['revising', 'to_pay']).toContain((await get(staff, o.id)).order.status);
  });
  it('采购员补充并提交的，采购员和提交人都能撤回', async () => {
    const d = await draft(staff);
    await staff.post(`/api/orders/${d.id}/handoff`, { rev: 1, content: content() });
    const b = await get(buyer, d.id);
    await buyer.post(`/api/orders/${d.id}/submit`, { rev: b.order.rev, content: content(), confirmDuplicate: true });
    expect((await get(staff, d.id)).can.revise).toBe(true);
    expect((await buyer.post(`/api/orders/${d.id}/revise`)).statusCode).toBe(200);
  });
  it('总经理和管理员能批自己提交的，也能互相批；别人不能批自己的', async () => {
    for (const [a, b] of [[gm, admin], [admin, gm]] as const) {
      const own = await submit(a);
      expect((await get(a, own.id)).can).toMatchObject({ approve: true, revise: true });
      expect((await approve(own.id, 1, a)).statusCode).toBe(200);
      const d = await get(a, own.id);
      expect(d.order).toMatchObject({ status: 'to_pay', approver: d.order.submitter ?? d.order.creator });
      const o = await submit(a);
      expect((await a.post('/api/orders/batch-approve', { items: [{ id: o.id, version: 1 }] })).json()).toEqual({ approved: 1, failed: [] });
      const p = await submit(a);
      expect((await approve(p.id, 1, b)).statusCode).toBe(200);
    }
    for (const c of [staff, buyer, finance, wh]) {
      const o = await submit(c);
      expect((await get(c, o.id)).can.approve).toBe(false);
      expect((await approve(o.id, 1, c)).statusCode).toBe(403);
      expect((await c.post('/api/orders/batch-approve', { items: [{ id: o.id, version: 1 }] })).statusCode).toBe(403);
      expect((await get(c, o.id)).order.status).toBe('pending');
      expect((await gm.post(`/api/orders/${o.id}/reject`, { version: 1, reason: '测试' })).statusCode).toBe(200);
    }
  });
  it('审批前供应商被拉黑，不能批准', async () => {
    const o = await submit(staff);
    await admin.post(`/api/suppliers/${oldSupplier}/status`, { status: 'paused', reason: '等核实' });
    expect((await approve(o.id)).json().error).toContain('暂停');
    await admin.post(`/api/suppliers/${oldSupplier}/status`, { status: 'normal', reason: '核实了' });
    expect((await approve(o.id)).statusCode).toBe(200);
  });
});

describe('交给采购员、作废、改到货信息、再来一单', () => {
  it('交给采购员：可以没有供应商和价格；采购员补齐提交，提交人还是原来的人', async () => {
    const c = { supplierId: null, items: [item(cable, '', '500')], expectedOn: null, receiver: '' };
    const d = await draft(staff, c);
    expect((await staff.post(`/api/orders/${d.id}/handoff`, { rev: 1, content: content({ ...c, items: [item(cable, '', '')] }) })).json().error).toContain('数量');
    const no = (await staff.post(`/api/orders/${d.id}/handoff`, { rev: 1, content: content(c) })).json().orderNo;
    expect(no).toMatch(/^CG/);
    expect((await get(staff, d.id)).can).toMatchObject({ edit: false, void: true });
    expect((await buyer.get('/api/todos')).json().items.some((t: any) => t.link === `/orders/${d.id}/edit` && t.title.includes('电力电缆 500 米'))).toBe(true);
    const b = await get(buyer, d.id);
    expect(b.can.edit).toBe(true);
    expect((await admin.put(`/api/orders/${d.id}`, { rev: b.order.rev, content: content() })).statusCode).toBe(403);
    const r = await buyer.post(`/api/orders/${d.id}/submit`, { rev: b.order.rev, content: content({ items: [item(cable, '56', '500')] }), confirmDuplicate: true });
    expect(r.json().orderNo).toBe(no);
    expect((await get(gm, d.id)).order).toMatchObject({ creator: '李四', submitter: '采购', status: 'pending' });
    // 采购员填的，被驳回后采购员也能改
    await gm.post(`/api/orders/${d.id}/reject`, { version: 1, reason: '再谈谈价' });
    expect((await get(buyer, d.id)).can.edit).toBe(true);
    expect((await get(staff, d.id)).can.edit).toBe(true);
  });
  it('作废：提交人和总经理可以，必须写原因，作废后什么都做不了', async () => {
    const o = await submit(staff);
    expect((await staff.post(`/api/orders/${o.id}/void`, {})).statusCode).toBe(400);
    expect((await buyer.post(`/api/orders/${o.id}/void`, { reason: 'x' })).statusCode).toBe(403);
    expect((await staff.post(`/api/orders/${o.id}/void`, { reason: '不买了' })).statusCode).toBe(200);
    expect((await approve(o.id)).statusCode).toBe(409);
    expect((await gm.post(`/api/orders/${o.id}/void`, { reason: 'x' })).statusCode).toBe(409);
    expect((await get(staff, o.id)).order).toMatchObject({ status: 'voided', voidReason: '不买了', voidedBy: '李四' });
    // 还没提交过审批、交给采购员后作废的，内容仍然看得到
    const d = await draft(staff);
    await staff.post(`/api/orders/${d.id}/handoff`, { rev: 1, content: content() });
    await gm.post(`/api/orders/${d.id}/void`, { reason: '不需要' });
    expect((await get(staff, d.id)).items).toHaveLength(1);
  });
  it('到货信息随时能改，留记录，不用重新审批', async () => {
    const o = await submit(staff);
    await approve(o.id);
    const body = { expectedOn: addDays(later, 3), deliveryType: 'site', address: '西门', receiver: '李四' };
    expect((await gm.put(`/api/orders/${o.id}/delivery`, body)).statusCode).toBe(403);
    expect((await staff.put(`/api/orders/${o.id}/delivery`, { ...body, expectedOn: '2020-01-01' })).statusCode).toBe(400);
    expect((await staff.put(`/api/orders/${o.id}/delivery`, body)).statusCode).toBe(200);
    const d = await get(staff, o.id);
    expect(d.order).toMatchObject({ status: 'to_pay', address: '西门', receiver: '李四' });
    expect(d.logs[0]).toMatchObject({ label: '修改到货信息', detail: { changes: { receiver: ['张三', '李四'] } } });
  });
  it('再来一单：内容都复制，日期往后推，结束的项目要重选', async () => {
    const o = await submit(staff, { items: [item(panel, '0.85', '20')], freight: '30' });
    const k = key();
    const id = (await staff.post(`/api/orders/${o.id}/copy`, { clientKey: k })).json().id;
    expect((await staff.post(`/api/orders/${o.id}/copy`, { clientKey: k })).json().id).toBe(id);
    const d = await get(staff, id);
    expect(d.content).toMatchObject({ projectId: project, supplierId: oldSupplier, items: [{ materialId: panel, unitPrice: '0.85', quantity: '20' }], freight: '30', expectedOn: later });
    expect((await other.post(`/api/orders/${o.id}/copy`, { clientKey: key() })).statusCode).toBe(404);
    expect((await gm.post(`/api/orders/${o.id}/copy`, { clientKey: key() })).statusCode).toBe(200);
    expect((await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: d.content, confirmDuplicate: true })).statusCode).toBe(200);
  });
  it('合并物资后，单据里的一起归过去，草稿自动换成保留的那条', async () => {
    const dup = (await staff.post('/api/materials', { name: '铠装电缆', spec: '3x95', priceUnit: '米' })).json().id;
    const o = await submit(staff, { items: [item(dup, '70', '5')] });
    await approve(o.id);
    const d = await draft(staff, { items: [item(dup, '71', '6')] });
    const before = (await staff.get(`/api/materials/${cable}`)).json().stats.count;
    expect((await admin.post(`/api/materials/${dup}/merge`, { intoId: cable })).statusCode).toBe(200);
    expect((await staff.get(`/api/materials/${cable}`)).json().stats.count).toBe(before + 1);
    expect((await get(staff, o.id)).items[0]).toMatchObject({ materialId: cable, name: '铠装电缆' });
    expect((await get(staff, d.id)).items[0]).toMatchObject({ materialId: cable, name: '电力电缆' });
  });
  it('同时提交，单号不重复', async () => {
    const ds = await Promise.all(Array.from({ length: 6 }, () => draft(staff)));
    const nos = await Promise.all(ds.map(async (d) => (await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content(), confirmDuplicate: true })).json().orderNo));
    expect(new Set(nos).size).toBe(6);
    const d = await draft(staff);
    const twice = await Promise.all([1, 2].map(() => staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content(), confirmDuplicate: true })));
    expect(twice.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });
  it('列表、筛选和搜索', async () => {
    const r = (await finance.get('/api/orders?scope=all&status=to_pay&q=' + encodeURIComponent('电缆 李四'))).json();
    expect(r.total).toBeGreaterThan(0);
    expect(r.items.every((o: any) => o.status === 'to_pay' && o.creator === '李四')).toBe(true);
    expect((await finance.get('/api/orders?scope=all&q=lgys')).json().total).toBeGreaterThan(0);
    expect((await finance.get('/api/orders?scope=all&q=' + encodeURIComponent('100%'))).json().total).toBe(0);
    expect((await other.get('/api/orders')).json().items.every((o: any) => o.creator === '王五')).toBe(true);
  });
});

describe('合同和报价单', () => {
  it('能看单据的人才能看附件；作废后看不到', async () => {
    const o = await submit(staff);
    const pdf = Buffer.from('%PDF-1.4 test contract content');
    expect((await other.upload(`/api/orders/${o.id}/files?name=a.pdf`, pdf)).statusCode).toBe(404);
    expect((await finance.upload(`/api/orders/${o.id}/files?name=a.pdf`, pdf)).statusCode).toBe(403);
    const fid = (await staff.upload(`/api/orders/${o.id}/files?name=${encodeURIComponent('合同.pdf')}`, pdf)).json().id;
    expect((await get(gm, o.id)).files).toEqual([expect.objectContaining({ id: fid, name: '合同.pdf' })]);
    expect((await gm.get(`/api/attachments/${fid}`)).rawPayload.equals(pdf)).toBe(true);
    for (const c of [other, wh]) expect((await c.get(`/api/attachments/${fid}`)).statusCode).toBe(404);
    expect((await finance.post(`/api/orders/${o.id}/files/${fid}/void`)).statusCode).toBe(403);
    expect((await staff.post(`/api/orders/${o.id}/files/${fid}/void`)).statusCode).toBe(200);
    expect((await gm.get(`/api/attachments/${fid}`)).statusCode).toBe(404);
  });
  it('程序的数据库账号删不掉单据，也改不了审批记录', async () => {
    await expect(ctx.db.deleteFrom('purchase_orders').execute()).rejects.toThrow(/denied/);
    await expect(ctx.db.deleteFrom('purchase_order_items').execute()).rejects.toThrow(/denied/);
    await expect(ctx.db.updateTable('order_approvals').set({ reason: 'x' }).execute()).rejects.toThrow(/denied/);
  });
});

describe('优惠和单价为 0', () => {
  let gift: number;
  beforeAll(async () => {
    gift = (await staff.post('/api/materials', { name: '赠送夹具', spec: 'A', category: '其他', priceUnit: '套' })).json().id;
  });
  it('总金额减掉优惠；单价 0 能提交、能批，不进历史价格，也不影响以后对比', async () => {
    const o = await submit(staff, { items: [item(cable, '10', '3'), item(gift, '0', '5')], freight: '2', discount: '1.62' });
    const d = await get(gm, o.id);
    expect(d.order).toMatchObject({ freight: '2.00', discount: '1.62', total: '30.38' });
    expect(d.items[1]).toMatchObject({ unitPrice: '0.00', amount: '0.00', change: null });
    expect((await gm.get('/api/orders/pending')).json().items.find((i: any) => i.id === o.id).total).toBe('30.38');
    expect((await approve(o.id)).statusCode).toBe(200);
    const saved = await ctx.db.selectFrom('purchase_orders').select(['approved_amount', 'discount']).where('id', '=', o.id).executeTakeFirstOrThrow();
    expect(saved).toEqual({ approved_amount: 3038, discount: 162 });
    const snap = await ctx.db.selectFrom('order_approvals').select('snapshot').where('order_id', '=', o.id).executeTakeFirstOrThrow();
    expect(snap.snapshot).toMatchObject({ discount: '1.62', total: '30.38' });
    expect((await staff.get(`/api/materials/${gift}`)).json().prices).toEqual([]);
    expect((await staff.get(`/api/orders/compare?ids=${gift}`)).json().items).toEqual({});
    // 以后正常买，不会拿 0 来比
    const next = await submit(staff, { items: [item(gift, '3', '5')] });
    expect((await get(gm, next.id)).items[0]).toMatchObject({ compare: null, change: null });
    // 撤回修改时优惠还在；再来一单不带优惠
    const again = (await staff.post(`/api/orders/${o.id}/copy`, { clientKey: key() })).json().id;
    expect((await get(staff, again)).content).toMatchObject({ freight: '2', discount: '0' });
    expect((await staff.post(`/api/orders/${o.id}/revise`)).statusCode).toBe(200);
    expect((await get(staff, o.id)).content).toMatchObject({ discount: '1.62', items: [{ unitPrice: '10.00' }, { unitPrice: '0.00' }] });
    for (const id of [o.id, next.id]) expect((await staff.post(`/api/orders/${id}/void`, { reason: '测试' })).statusCode).toBe(200);
    await staff.post(`/api/orders/${again}/delete`);
  });
  it('更新前就打开着的网页、更新前的草稿没有优惠这一项，也能用', async () => {
    const d = await draft(staff);
    const row = await ctx.db.selectFrom('purchase_orders').select('draft').where('id', '=', d.id).executeTakeFirstOrThrow();
    const { discount: _, ...old } = row.draft as any;
    await ctx.db.updateTable('purchase_orders').set({ draft: JSON.stringify(old) }).where('id', '=', d.id).execute();
    expect((await get(staff, d.id)).content.discount).toBe('0');
    expect((await staff.post(`/api/orders/${d.id}/submit`, { rev: d.rev, content: content(), confirmDuplicate: true })).statusCode).toBe(200);
    expect((await get(staff, d.id)).order).toMatchObject({ discount: '0.00', total: '55900.00' });
    expect((await staff.post(`/api/orders/${d.id}/void`, { reason: '测试' })).statusCode).toBe(200);
  });
});
