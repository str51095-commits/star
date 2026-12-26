import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(40)]);
const storage: FileStorage = { async put() {}, async get() { return JPG; } };

let ctx: Ctx;
let admin: Client, buyer: Client, gm: Client, finance: Client, staff: Client, other: Client, keeper: Client, both: Client;
let project = 0, ended = 0, stockProject = 0, supplier = 0, seq = 0;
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
    ['兼职', '13800000008', ['warehouse', 'finance']],
  ];
  for (const [name, phone, roles] of people) {
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, other, keeper, both] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
  ended = (await buyer.post('/api/projects', { name: 'B 车棚' })).json().id;
  await buyer.post(`/api/projects/${ended}/end`);
  stockProject = (await staff.get('/api/projects')).json().items.find((p: any) => p.isStock).id;
  supplier = (await staff.post('/api/suppliers', { name: '宁夏某某电缆有限公司', contact: '王', phone: '13911112222' })).json().id;
});
afterAll(() => ctx.close());

async function mat(name: string, unit = '米') {
  const r = await staff.post('/api/materials', { name, spec: '', category: '其他', priceUnit: unit });
  expect(r.statusCode).toBe(200);
  return r.json().id as number;
}
const stock = async (id: number) => (await staff.get(`/api/materials/${id}`)).json().material.stock as string;
const ask = (type: 'issue' | 'return', items: Array<[number, string]>, over: Record<string, unknown> = {}, c = staff) =>
  c.post('/api/stock/requests', { clientKey: `stock-key-${++seq}`, type, projectId: project, items: items.map(([materialId, quantity]) => ({ materialId, quantity })), remark: '', ...over });
const confirm = (id: number, c = keeper) => c.post(`/api/stock/requests/${id}/confirm`);
const take = async (id: number, c = keeper) => (await c.get(`/api/stock/takes/${id}`)).json();
const count = (id: number, items: object[], c = keeper) => c.put(`/api/stock/takes/${id}/items`, { items });
/** 盘点一次，把库存调成这个数 */
async function setStock(items: Array<[number, string]>) {
  const t = (await keeper.post('/api/stock/takes')).json();
  expect(t.existed).toBe(false);
  expect((await count(t.id, items.map(([materialId, actual]) => ({ materialId, actual })))).statusCode).toBe(200);
  expect((await keeper.post(`/api/stock/takes/${t.id}/submit`)).statusCode).toBe(200);
  const r = await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 });
  expect(r.statusCode).toBe(200);
  return t.id as number;
}

describe('盘点', () => {
  it('原来就有的货用盘点录进来；盘点人不能复核；别的角色不能盘', async () => {
    const a = await mat('支架');
    for (const c of [staff, buyer, gm, finance, admin]) expect((await c.post('/api/stock/takes')).statusCode).toBe(403);
    expect((await staff.get('/api/stock/takes')).statusCode).toBe(403);
    const t = (await both.post('/api/stock/takes')).json();
    // 只能有一张没完成的
    expect((await keeper.post('/api/stock/takes')).json()).toMatchObject({ id: t.id, existed: true });
    expect((await keeper.post(`/api/stock/takes/${t.id}/submit`)).statusCode).toBe(400);
    expect((await count(t.id, [{ materialId: a, actual: '1.2345' }])).statusCode).toBe(400);
    expect((await count(t.id, [{ materialId: a, actual: '-3' }])).statusCode).toBe(400);
    expect((await count(t.id, [{ materialId: a, actual: '60', reason: '原来就有的' }])).statusCode).toBe(200);
    expect((await take(t.id)).items[0]).toMatchObject({ book: '0', actual: '60', diff: '+60', reason: '原来就有的', counter: '仓管' });
    expect((await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(409);
    expect((await keeper.post(`/api/stock/takes/${t.id}/submit`)).statusCode).toBe(200);
    expect(await stock(a)).toBe('0');
    // 兼职有财务角色，但单子是他开的
    expect((await both.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(403);
    expect(await take(t.id, both)).toMatchObject({ selfCounted: true, can: { review: false } });
    expect((await both.get('/api/todos')).json().items.map((i: any) => i.title)).not.toContain('盘点等你复核');
    expect((await finance.get('/api/todos')).json().items.map((i: any) => i.title)).toContain('盘点等你复核');
    for (const c of [keeper, buyer, staff]) expect((await c.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(403);
    expect((await finance.post(`/api/stock/takes/${t.id}/approve`, { version: 9 })).statusCode).toBe(409);
    const rs = await Promise.all([finance, gm, admin].map((c) => c.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect(await stock(a)).toBe('60');
    expect(await take(t.id)).toMatchObject({ status: 'done', stockDocNo: expect.stringMatching(/^TZ\d{8}-\d\d$/) });
    expect((await count(t.id, [{ materialId: a, actual: '1' }])).statusCode).toBe(409);
  });

  it('只填过数的人也不能复核；退回重盘；旧内容不能批', async () => {
    const a = await mat('桥架');
    const t = (await keeper.post('/api/stock/takes')).json();
    await count(t.id, [{ materialId: a, actual: '5' }], both);
    await keeper.post(`/api/stock/takes/${t.id}/submit`);
    expect((await both.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(403);
    expect((await gm.post(`/api/stock/takes/${t.id}/return`, { version: 1, reason: '' })).statusCode).toBe(400);
    expect((await gm.post(`/api/stock/takes/${t.id}/return`, { version: 1, reason: '数不对' })).statusCode).toBe(200);
    expect((await keeper.get('/api/todos')).json().items.find((i: any) => i.key === `stocktake_${t.id}`)).toMatchObject({ title: '盘点被退回，要重新数', detail: '原因：数不对' });
    await count(t.id, [{ materialId: a, actual: '6' }]);
    await keeper.post(`/api/stock/takes/${t.id}/submit`);
    expect((await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(409);
    expect((await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 2 })).statusCode).toBe(200);
    expect(await stock(a)).toBe('6');
  });

  it('盘点后又出库：按差异调整，不会把出库的加回来；差得太多调不了要重盘', async () => {
    const a = await mat('槽钢', '根');
    await setStock([[a, '100']]);
    const t = (await keeper.post('/api/stock/takes')).json();
    expect((await take(t.id)).rest.find((x: any) => x.materialId === a)).toMatchObject({ book: '100' });
    await count(t.id, [{ materialId: a, actual: '98' }]);
    const r = (await ask('issue', [[a, '10']])).json();
    expect((await confirm(r.id)).statusCode).toBe(200);
    // 只改原因，账面数还是填数那一刻的
    await count(t.id, [{ materialId: a, reason: '少了 2 根' }]);
    expect((await take(t.id)).items.find((x: any) => x.materialId === a)).toMatchObject({ book: '100', diff: '-2', reason: '少了 2 根' });
    await keeper.post(`/api/stock/takes/${t.id}/submit`);
    await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 });
    expect(await stock(a)).toBe('88');

    const t2 = (await keeper.post('/api/stock/takes')).json();
    await count(t2.id, [{ materialId: a, actual: '8' }]);
    const r2 = (await ask('issue', [[a, '20']])).json();
    await confirm(r2.id);
    await keeper.post(`/api/stock/takes/${t2.id}/submit`);
    const bad = await gm.post(`/api/stock/takes/${t2.id}/approve`, { version: 1 });
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error).toContain('退回重盘');
    expect(await stock(a)).toBe('68');
    expect((await gm.post(`/api/stock/takes/${t2.id}/void`, { reason: '不盘了' })).statusCode).toBe(403);
    expect((await keeper.post(`/api/stock/takes/${t2.id}/void`, { reason: '不盘了' })).statusCode).toBe(200);
    expect(await stock(a)).toBe('68');
  });

  it('没差异不生成调整单；去掉填的数就不算这次盘点', async () => {
    const [a, b] = [await mat('角钢'), await mat('扁钢')];
    await setStock([[a, '5'], [b, '7']]);
    const t = (await keeper.post('/api/stock/takes')).json();
    await count(t.id, [{ materialId: a, actual: '5' }, { materialId: b, actual: '0' }]);
    await count(t.id, [{ materialId: b, actual: '' }]);
    expect((await take(t.id)).rest.map((x: any) => x.materialId)).toContain(b);
    await keeper.post(`/api/stock/takes/${t.id}/submit`);
    expect((await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).json().docNo).toBe(null);
    expect([await stock(a), await stock(b)]).toEqual(['5', '7']);
  });
});

describe('领用和退库', () => {
  it('提交领用、仓管确认后才出库；记录领用人和项目', async () => {
    const a = await mat('电缆');
    await setStock([[a, '50']]);
    expect((await ask('issue', [[a, '51']])).json().error).toContain('仓库里只有 50 米');
    expect((await ask('issue', [[a, '0']])).statusCode).toBe(400);
    expect((await ask('issue', [[a, '']])).statusCode).toBe(400);
    expect((await ask('issue', [])).statusCode).toBe(400);
    expect((await ask('issue', [[a, '1'], [a, '2']])).statusCode).toBe(400);
    expect((await ask('issue', [[a, '1']], { projectId: null })).statusCode).toBe(400);
    expect((await ask('issue', [[a, '1']], { projectId: ended })).statusCode).toBe(400);
    expect((await ask('issue', [[a, '1']], { projectId: stockProject })).statusCode).toBe(400);
    const r = (await ask('issue', [[a, '20.5']])).json();
    expect(r.docNo).toMatch(/^LY\d{8}-\d\d$/);
    expect(await stock(a)).toBe('50');
    for (const c of [staff, buyer, gm, admin, finance]) expect((await confirm(r.id, c)).statusCode).toBe(403);
    expect((await other.get(`/api/stock/requests/${r.id}`)).statusCode).toBe(404);
    expect((await other.post(`/api/stock/requests/${r.id}/cancel`)).statusCode).toBe(404);
    expect((await gm.post(`/api/stock/requests/${r.id}/cancel`)).statusCode).toBe(403);
    expect((await other.get('/api/stock/requests?scope=all')).statusCode).toBe(403);
    expect((await keeper.get('/api/todos')).json().items.find((i: any) => i.key === 'stock_requests').title).toBe('1 张领用、退库等你确认');
    // 点两次只出一次
    const rs = await Promise.all([confirm(r.id), confirm(r.id, both), confirm(r.id)]);
    expect(rs.map((x) => x.statusCode).sort()).toEqual([200, 409, 409]);
    expect(await stock(a)).toBe('29.5');
    const d = (await staff.get(`/api/stock/requests/${r.id}`)).json();
    expect(d).toMatchObject({ status: 'done', statusLabel: '已出库', project: 'A 厂房', creator: '李四', stockDocNo: expect.stringMatching(/^CK/), can: { confirm: false, cancel: false } });
    const l = (await keeper.get(`/api/stock/ledger?materialId=${a}`)).json().items;
    expect(l[0]).toMatchObject({ change: '-20.5', balance: '29.5', typeLabel: '领用出库', project: 'A 厂房', requester: '李四', source: { text: r.docNo, link: `/stock/requests/${r.id}` } });
    expect(l[1]).toMatchObject({ change: '+50', typeLabel: '盘点调整' });
    expect((await staff.get('/api/stock/ledger')).statusCode).toBe(403);
    // 用不完退回来，已结束的项目也能退
    const back = (await ask('return', [[a, '3']], { projectId: ended })).json();
    expect(back.docNo).toMatch(/^TK/);
    await confirm(back.id);
    expect(await stock(a)).toBe('32.5');
  });

  it('重复提交只算一张；撤销和退回后不能再确认', async () => {
    const a = await mat('线管');
    await setStock([[a, '10']]);
    const same = await Promise.all([1, 2, 3].map(() => ask('issue', [[a, '1']], { clientKey: 'same-client-key' })));
    expect(new Set(same.map((r) => r.json().id)).size).toBe(1);
    const id = same[0]!.json().id;
    expect((await staff.post(`/api/stock/requests/${id}/reject`, { reason: 'x' })).statusCode).toBe(403);
    expect((await keeper.post(`/api/stock/requests/${id}/reject`, { reason: ' ' })).statusCode).toBe(400);
    expect((await staff.post(`/api/stock/requests/${id}/cancel`)).statusCode).toBe(200);
    expect((await confirm(id)).statusCode).toBe(409);
    const r = (await ask('issue', [[a, '1']])).json();
    expect((await keeper.post(`/api/stock/requests/${r.id}/reject`, { reason: '留给别的项目' })).statusCode).toBe(200);
    expect((await staff.get(`/api/stock/requests/${r.id}`)).json()).toMatchObject({ statusLabel: '已退回', rejectReason: '留给别的项目' });
    expect((await confirm(r.id)).statusCode).toBe(409);
    expect(await stock(a)).toBe('10');
  });

  it('几个人抢同一批货：库存不会变成负数；一张单要么全出要么不出', async () => {
    const [a, b] = [await mat('螺栓', '个'), await mat('螺母', '个')];
    await setStock([[a, '10'], [b, '100']]);
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push((await ask('issue', i % 2 ? [[a, '3'], [b, '3']] : [[b, '3'], [a, '3']])).json().id);
    const rs = await Promise.all(ids.map((id) => confirm(id)));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 409, 409, 409]);
    expect([await stock(a), await stock(b)]).toEqual(['1', '91']);
    expect((await keeper.get(`/api/stock/requests/${ids[rs.findIndex((r) => r.statusCode === 409)]}`)).json().items.find((i: any) => i.materialId === a)).toMatchObject({ stock: '1', short: true });
    for (const id of ids.filter((_, n) => rs[n]!.statusCode === 409)) await staff.post(`/api/stock/requests/${id}/cancel`);
  });
});

describe('和别的模块配合', () => {
  it('库存列表、低库存提醒', async () => {
    const a = await mat('熔断器', '个');
    const edit = (lowStock: string) => keeper.put(`/api/materials/${a}`, { name: '熔断器', spec: '', category: '其他', priceUnit: '个', lowStock, aliases: ['保险丝'] });
    expect((await staff.get(`/api/stock?q=${encodeURIComponent('保险丝')}`)).json().total).toBe(0);
    await edit('5');
    const low = async () => (await staff.get(`/api/stock?filter=low&q=${encodeURIComponent('保险丝')}`)).json();
    expect((await low()).items).toEqual([{ id: a, name: '熔断器', spec: '', unit: '个', quantity: '0', low: true, lowStock: '5' }]);
    for (const c of [keeper, buyer]) expect((await c.get('/api/todos')).json().items.find((i: any) => i.key === 'low_stock')?.title).toBe('1 种物资库存不多了');
    for (const c of [staff, gm]) expect((await c.get('/api/todos')).json().items.find((i: any) => i.key === 'low_stock')).toBeUndefined();
    await setStock([[a, '6']]);
    expect((await low()).total).toBe(0);
    await edit('6');
    expect((await low()).total).toBe(1);
    await edit('');
    expect((await low()).total).toBe(0);
    expect((await staff.get(`/api/stock?q=${encodeURIComponent('bxs')}`)).json().items[0].quantity).toBe('6');
  });

  it('填单和审批能看到库存；验收入库进流水，点得回采购单；领走以后作废不了验收', async () => {
    const a = await mat('铜排');
    await setStock([[a, '4']]);
    expect((await staff.get(`/api/orders/compare?ids=${a}`)).json().stock).toEqual({ [a]: '4' });
    const c = { projectId: project, supplierId: supplier, items: [{ materialId: a, unitPrice: '10', quantity: '10', unitKey: '' }], freight: '0', discount: '0', expectedOn: addDays(today, 5), deliveryType: 'warehouse', address: '', receiver: '张三', remark: '', urgent: false, urgentReason: '' };
    const id = (await staff.post('/api/orders', { clientKey: 'stock-order-1', content: c })).json().id;
    const no = (await staff.post(`/api/orders/${id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).json().orderNo;
    expect((await gm.get(`/api/orders/${id}`)).json().items[0].stock).toBe('4');
    expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
    expect((await finance.post(`/api/orders/${id}/pay`, { version: 1, holder: '宁夏某某电缆有限公司', bank: '工行', account: '6222021234567890123', paidOn: today })).statusCode).toBe(200);
    const d = (await staff.get(`/api/orders/${id}`)).json();
    expect(d.items[0].stock).toBe(null);
    const photo = (await staff.upload(`/api/orders/${id}/photos?name=a.jpg`, JPG)).json().id;
    expect((await staff.post(`/api/orders/${id}/deliveries`, { clientKey: 'stock-delivery', deliveredOn: today, deliveryType: 'warehouse', items: [{ itemId: d.receiving.items[0].id, received: '10', accepted: '10', reason: '' }], photoIds: [photo] })).statusCode).toBe(200);
    expect((await keeper.get(`/api/stock/ledger?q=${no}`)).json().items[0]).toMatchObject({ change: '+10', balance: '14', typeLabel: '采购入库', source: { text: no, link: `/o/${no}` } });
    const r = (await ask('issue', [[a, '12']])).json();
    await confirm(r.id);
    const did = (await staff.get(`/api/orders/${id}`)).json().receiving.deliveries[0].id;
    expect((await staff.post(`/api/orders/${id}/deliveries/${did}/void`, { reason: '填错' })).statusCode).toBe(409);
    expect(await stock(a)).toBe('2');
  });

  it('合并物资：领用单跟着走；正在盘的不能合并、不能改库存单位', async () => {
    const [a, b] = [await mat('汇流箱', '台'), await mat('直流汇流箱', '台')];
    await setStock([[a, '3'], [b, '2']]);
    const r = (await ask('issue', [[a, '1'], [b, '1']])).json();
    const t = (await keeper.post('/api/stock/takes')).json();
    await count(t.id, [{ materialId: a, actual: '3' }]);
    expect((await admin.post(`/api/materials/${a}/merge`, { intoId: b })).json().error).toContain('正在盘');
    await keeper.post(`/api/stock/takes/${t.id}/void`, { reason: '先合并' });
    expect((await admin.post(`/api/materials/${a}/merge`, { intoId: b })).statusCode).toBe(200);
    expect(await stock(b)).toBe('5');
    expect((await confirm(r.id)).statusCode).toBe(200);
    expect(await stock(b)).toBe('3');
    const l = (await keeper.get(`/api/stock/ledger?materialId=${b}`)).json();
    expect(l.items.map((x: any) => [x.typeLabel, x.change])).toEqual([['领用出库', '-2'], ['合并物资', '+3'], ['合并物资', '-3'], ['盘点调整', '+2'], ['盘点调整', '+3']]);

    const c = await mat('光缆');
    const back = (await ask('return', [[c, '1']])).json();
    const unit = () => keeper.put(`/api/materials/${c}`, { name: '光缆', spec: '', category: '其他', priceUnit: '米', stockUnit: '盘', unitsPerStock: '100', aliases: [] });
    expect((await unit()).json().error).toContain(back.docNo);
    await staff.post(`/api/stock/requests/${back.id}/cancel`);
    const t2 = (await keeper.post('/api/stock/takes')).json();
    await count(t2.id, [{ materialId: c, actual: '0' }]);
    expect((await unit()).json().error).toContain(t2.docNo);
    await keeper.post(`/api/stock/takes/${t2.id}/void`, { reason: '改单位' });
    expect((await unit()).statusCode).toBe(200);
  });

  it('同时盘点复核、领用、合并，不会卡死，库存和流水对得上', async () => {
    const ms = [await mat('甲', '个'), await mat('乙', '个'), await mat('丙', '个')];
    await setStock(ms.map((m) => [m, '50']));
    const reqs: number[] = [];
    for (let i = 0; i < 6; i++) reqs.push((await ask(i % 3 ? 'issue' : 'return', i % 2 ? [[ms[0]!, '2'], [ms[1]!, '2'], [ms[2]!, '2']] : [[ms[2]!, '2'], [ms[1]!, '2'], [ms[0]!, '2']])).json().id);
    const t = (await keeper.post('/api/stock/takes')).json();
    await count(t.id, [{ materialId: ms[1], actual: '49' }, { materialId: ms[2], actual: '51' }]);
    await keeper.post(`/api/stock/takes/${t.id}/submit`);
    const rs = await Promise.all([...reqs.map((id) => confirm(id)), gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 }), admin.post(`/api/materials/${ms[0]}/merge`, { intoId: ms[1] })]);
    expect(rs.filter((r) => r.statusCode >= 500)).toEqual([]);
    for (const m of ms) {
      const s = await ctx.db.selectFrom('stock').select('quantity').where('material_id', '=', m).executeTakeFirstOrThrow();
      const last = await ctx.db.selectFrom('stock_ledger').select('balance').where('material_id', '=', m).orderBy('id', 'desc').limit(1).executeTakeFirstOrThrow();
      const sum = (await ctx.db.selectFrom('stock_ledger').select('change_qty').where('material_id', '=', m).execute()).reduce((x, l) => x + Number(l.change_qty), 0);
      expect(last.balance).toBe(s.quantity);
      expect(sum).toBe(Number(s.quantity));
    }
  });
});
