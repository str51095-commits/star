import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { parseList, type Page } from '../src/contracts/parse.js';
import { plainText, readList } from '../src/contracts/read.js';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

/** 样本是编的，版式和真的一样：分组标题、折行、页脚、说明页、逐串电缆附表 */
const PDF = readFileSync(new URL('./fixtures/list-text.pdf', import.meta.url));

describe('读清单', () => {
  const page = (...lines: string[]): Page => ({
    width: 900,
    straight: true,
    pieces: lines.flatMap((l, n) => l.split('|').map((t, i, all) => ({ text: t.trim(), cx: all.length === 1 ? 150 : [40, 160, 320, 440, 520, 600, 700][i]!, cy: 20 + n * 30, w: Math.min(100, t.trim().length * 12), h: 14 })).filter((p) => p.text)),
  });
  const short = (p: Page) => parseList([p]).items.map((i) => [i.group, i.name, i.spec, i.unit, i.quantity].join('/'));

  it('电子版 PDF：按采购量，分组标题记下来，页脚、说明、附表不算', async () => {
    const r = await readList(PDF);
    expect(r).toMatchObject({ source: 'text', truncated: false });
    expect(r.items).toHaveLength(15);
    expect(r.items[0]).toEqual({ group: '主要设备', name: '光伏组件', spec: '晶硅 JX-600N，600W，2278×1134×30', unit: '块', quantity: '1210' });
    expect(r.items[2]).toMatchObject({ spec: '400kW，2进1出（进线开关约250A，总开关不小于630A，带计量和防孤岛保护）', unit: '台', quantity: '2' });
    expect(r.items[8]).toMatchObject({ group: '支架和固定（彩钢瓦平铺，打孔固定）', name: '铝合金导轨', unit: '米', quantity: '2900' });
    expect(r.items.at(-1)).toEqual({ group: '辅材', name: '警示标识', spec: '直流有电、当心触电', unit: '套', quantity: '1' });
    expect(r.items.map((i) => i.quantity)).toEqual(['1210', '6', '2', '2000', '2000', '130', '40', '14', '2900', '2350', '5850', '155', '8', '3300', '1']);
  });
  it('只有计算量、或者只写数量的，也能读；没有表格的读出来是空的', () => {
    expect(short(page('序号|名称|规格|单位|计算量', '1|电缆|3×95|米|1,200', '2|桥架|200×100|米|85.5'))).toEqual(['/电缆/3×95/米/1200', '/桥架/200×100/米/85.5']);
    expect(short(page('序号|材料名称|规格型号|单位|数量|备注', '一、电缆', '1|电缆|3×95|米|100|现场量过', '二、桥架', '2|桥架|200|米|10|'))).toEqual(['电缆/电缆/3×95/米/100', '桥架/桥架/200/米/10']);
    expect(short(page('今天天气很好', '没有清单'))).toEqual([]);
  });
  it('PDF 里的部首字换回常用字', () => {
    expect(plainText('⽀架⻓度22⽶，螺⺟垫⽚，打㬵')).toBe('支架长度22米，螺母垫片，打胶');
  });
});

let ctx: Ctx;
let admin: Client, buyer: Client, gm: Client, finance: Client, staff: Client, keeper: Client, pm: Client, pm2: Client;
let pmId = 0, pm2Id = 0, A = 0, B = 0, supplier = 0, seq = 0;
const files = new Map<string, Buffer>();
const storage: FileStorage = {
  async put(k, b) {
    files.set(k, b);
  },
  async get(k) {
    return files.get(k)!;
  },
};
const today = todayCN();

beforeAll(async () => {
  ctx = await setup({ dataEncryptionKey: randomBytes(32).toString('base64') }, storage);
  await ctx.app.close();
  ctx.app = await buildApp({ config: ctx.config, db: ctx.db, storage, readList });
  const cs: Client[] = [];
  const people: Array<[string, string, string[]]> = [
    ['管理员', '13800000001', ['admin']],
    ['采购', '13800000002', ['buyer']],
    ['马总', '13800000003', ['gm']],
    ['财务', '13800000004', ['finance']],
    ['李四', '13800000005', []],
    ['仓管', '13800000007', ['warehouse']],
    ['项目经理甲', '13800000008', ['pm']],
    ['项目经理乙', '13800000009', ['pm']],
  ];
  const ids: number[] = [];
  for (const [name, phone, roles] of people) {
    ids.push(await createUser(ctx.db, { name, phone, roles: roles as any }));
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff, keeper, pm, pm2] = cs as any;
  [pmId, pm2Id] = [ids[6]!, ids[7]!];
  A = (await buyer.post('/api/projects', { name: 'A 厂房' })).json().id;
  B = (await buyer.post('/api/projects', { name: 'B 车棚' })).json().id;
  supplier = (await staff.post('/api/suppliers', { name: '宁夏某某电缆有限公司', contact: '王', phone: '13911112222' })).json().id;
});
afterAll(() => ctx.close());

const detail = async (id = A, c = gm) => (await c.get(`/api/projects/${id}`)).json();
interface Row { materialId?: number | null; group?: string; name: string; spec?: string; unit: string; quantity: string }
const save = (items: Row[], baseVersion: number, c = pm, id = A, clientKey = `list-key-${++seq}`) =>
  c.post(`/api/projects/${id}/list`, { clientKey, baseVersion, items: items.map((i) => ({ materialId: null, group: '', spec: '', ...i })) });
const item = async (name: string, id = A) => (await detail(id)).list.items.find((i: any) => i.name === name);
async function setStock(items: Array<[number, string]>) {
  const t = (await keeper.post('/api/stock/takes')).json();
  await keeper.put(`/api/stock/takes/${t.id}/items`, { items: items.map(([materialId, actual]) => ({ materialId, actual })) });
  await keeper.post(`/api/stock/takes/${t.id}/submit`);
  expect((await gm.post(`/api/stock/takes/${t.id}/approve`, { version: 1 })).statusCode).toBe(200);
}
async function ask(type: 'issue' | 'return', items: Array<[number, string]>, projectId = A, c = staff) {
  const r = await c.post('/api/stock/requests', { clientKey: `req-key-${++seq}`, type, projectId, items: items.map(([materialId, quantity]) => ({ materialId, quantity })), remark: '' });
  expect(r.statusCode).toBe(200);
  return r.json().id as number;
}
const confirm = async (id: number) => expect((await keeper.post(`/api/stock/requests/${id}/confirm`)).statusCode).toBe(200);
async function order(projectId: number, materialId: number, price: string, quantity: string, over: Record<string, unknown> = {}, c = staff) {
  const content = { projectId, supplierId: supplier, items: [{ materialId, unitPrice: price, quantity, unitKey: '' }], freight: '0', discount: '0', expectedOn: addDays(today, 10), deliveryType: 'warehouse', address: '', receiver: '张三', remark: '', urgent: false, urgentReason: '', ...over };
  const id = (await c.post('/api/orders', { clientKey: `order-key-${++seq}`, content })).json().id as number;
  expect((await c.post(`/api/orders/${id}/submit`, { rev: 1, content, confirmDuplicate: true })).statusCode).toBe(200);
  return id;
}
const approve = async (id: number) => expect((await gm.post(`/api/orders/${id}/approve`, { version: 1 })).statusCode).toBe(200);
const pay = async (id: number) => expect((await finance.post(`/api/orders/${id}/pay`, { version: 1, holder: '宁夏某某电缆有限公司', bank: '工商银行', account: '6222021234567890123', paidOn: today })).statusCode).toBe(200);

describe('指定项目经理', () => {
  it('只有总经理和管理员能指定，要先有这个岗位；换人后原来的马上看不到', async () => {
    for (const c of [buyer, finance, keeper, pm, staff]) expect((await c.post(`/api/projects/${A}/manager`, { userId: pmId })).statusCode).toBe(403);
    expect((await gm.post(`/api/projects/${A}/manager`, { userId: 5 })).json().error).toContain('没有"项目经理"岗位');
    expect((await pm.get(`/api/projects/${A}`)).statusCode).toBe(404);
    expect((await gm.post(`/api/projects/${A}/manager`, { userId: pm2Id })).statusCode).toBe(200);
    expect((await detail(A, pm2)).project).toMatchObject({ name: 'A 厂房', manager: '项目经理乙' });
    expect((await admin.post(`/api/projects/${A}/manager`, { userId: pmId })).statusCode).toBe(200);
    expect((await pm2.get(`/api/projects/${A}`)).statusCode).toBe(404);
    expect((await gm.post(`/api/projects/${B}/manager`, { userId: pm2Id })).statusCode).toBe(200);
    expect((await detail()).managers.map((m: any) => m.name)).toEqual(['项目经理甲', '项目经理乙']);
    const stock = (await staff.get('/api/projects')).json().items.find((p: any) => p.isStock).id;
    expect((await gm.post(`/api/projects/${stock}/manager`, { userId: pmId })).statusCode).toBe(400);
    expect((await gm.post('/api/projects/999999/manager', { userId: pmId })).statusCode).toBe(404);
  });
  it('项目列表：项目经理只列自己的；没有岗位的员工一个都打不开', async () => {
    const names = async (c: Client) => (await c.get('/api/projects?all=1&mine=1')).json().items.map((p: any) => p.name);
    expect(await names(pm)).toEqual(['A 厂房']);
    expect(await names(staff)).toEqual([]);
    for (const c of [gm, buyer, finance, keeper]) expect(await names(c)).toContain('B 车棚');
    // 填单选项目不受影响
    expect((await staff.get('/api/projects')).json().items.map((p: any) => p.name)).toContain('B 车棚');
    expect((await staff.get(`/api/projects/${A}`)).statusCode).toBe(404);
    expect((await new Client(ctx.app).get(`/api/projects/${A}`)).statusCode).toBe(401);
  });
  it('取消项目经理岗位以后，自己的项目也看不到了', async () => {
    expect((await admin.put(`/api/admin/users/${pm2Id}/roles`, { roles: [] })).statusCode).toBe(200);
    expect((await pm2.get(`/api/projects/${B}`)).statusCode).toBe(404);
    expect((await admin.put(`/api/admin/users/${pm2Id}/roles`, { roles: ['pm'] })).statusCode).toBe(200);
    expect((await pm2.get(`/api/projects/${B}`)).statusCode).toBe(200);
  });
});

describe('项目改名', () => {
  it('总经理、采购员、管理员能改；单据跟着显示新名字，旧名字留在记录里；不能重名', async () => {
    const id = (await gm.post('/api/projects', { name: '写错的名字' })).json().id;
    await gm.post(`/api/projects/${id}/manager`, { userId: pmId });
    const rename = (c: Client, name: string, to = id) => c.post(`/api/projects/${to}/name`, { name });
    for (const c of [pm, finance, keeper, staff]) expect((await rename(c, '乱改')).statusCode).toBe(403);
    expect((await rename(buyer, '  ')).statusCode).toBe(400);
    const taken = (await gm.get('/api/projects?all=1')).json().items.find((p: any) => p.id === A).name;
    expect((await rename(gm, taken)).statusCode).toBe(409);
    expect((await rename(admin, '写错的 名字')).statusCode).toBe(200);
    expect((await rename(buyer, '改对的名字')).statusCode).toBe(200);
    expect((await rename(buyer, '改对的名字')).statusCode).toBe(200);
    const d = (await pm.get(`/api/projects/${id}`)).json();
    expect(d.project).toMatchObject({ name: '改对的名字', managerId: pmId });
    expect(d.logs.filter((l: any) => l.label === '改名').map((l: any) => l.note)).toEqual(['写错的 名字 → 改对的名字', '写错的名字 → 写错的 名字']);
    const stock = (await gm.get('/api/projects?all=1')).json().items.find((p: any) => p.isStock).id;
    expect((await rename(gm, '别的', stock)).statusCode).toBe(400);
    expect((await rename(gm, '没有', 999999)).statusCode).toBe(404);
    // 旧名字空出来了，可以再用
    const again = (await gm.post('/api/projects', { name: '写错的名字' })).json().id;
    for (const x of [id, again]) await gm.post(`/api/projects/${x}/end`);
  });
});

describe('上传和保存清单', () => {
  it('只读不存；别的项目经理、采购员、财务、仓管不能传', async () => {
    for (const c of [buyer, finance, keeper, pm2, staff]) {
      expect((await c.upload(`/api/projects/${A}/list/read`, PDF)).statusCode).toBe(403);
      expect((await c.upload(`/api/projects/${A}/list/file`, PDF)).statusCode).toBe(403);
      expect((await save([{ name: '电缆', unit: '米', quantity: '1' }], 0, c)).statusCode).toBe(403);
    }
    const m = (await staff.post('/api/materials', { name: '直流桥架', spec: '100*50', category: '其他', priceUnit: '米' })).json().id;
    const r = (await pm.upload(`/api/projects/${A}/list/read`, PDF)).json();
    expect(r.items).toHaveLength(15);
    expect(r.items.every((i: any) => i.match === null)).toBe(true);
    expect((await detail()).list).toBeNull();
    expect((await ctx.db.selectFrom('materials').select('id').execute()).map((x) => x.id)).toEqual([m]);
    expect((await pm.upload(`/api/projects/${A}/list/read`, Buffer.alloc(300, 0x41))).json().error).toContain('只能读');
  });

  it('核对后保存：物资库里没有的加进去，组件按瓦计价按块存；有的对上', async () => {
    const r = (await pm.upload(`/api/projects/${A}/list/read`, PDF)).json();
    const s = await save(r.items, 0);
    expect(s.json()).toEqual({ version: 1 });
    const d = await detail();
    expect(d.list).toMatchObject({ version: 1, by: '项目经理甲' });
    expect(d.list.items).toHaveLength(15);
    expect(d.list.items[0]).toMatchObject({ seq: 1, group: '主要设备', name: '光伏组件', unit: '块', quantity: '1210', issued: '0', pending: '0', stock: '0', state: 'none', over: null });
    const panel = (await staff.get(`/api/materials/${d.list.items[0].materialId}`)).json().material;
    expect(panel).toMatchObject({ category: '组件', priceUnit: 'W', stockUnit: '块', unitsPerStock: '600' });
    const cable = (await staff.get(`/api/materials/${d.list.items[3].materialId}`)).json().material;
    expect(cable).toMatchObject({ category: '电缆', priceUnit: '米', stockUnit: '米' });
    expect(d.logs[0]).toMatchObject({ label: '保存用料清单', note: '第 1 版，共 15 种', operator: '项目经理甲' });
    // 再传一次同样的，全部对得上
    const again = (await pm.upload(`/api/projects/${A}/list/read`, PDF)).json();
    expect(again.items.map((i: any) => i.match?.id)).toEqual(d.list.items.map((i: any) => i.materialId));
  });

  it('清单原件存起来，能看这个项目的人才能打开', async () => {
    expect((await pm.upload(`/api/projects/${A}/list/file?name=清单.pdf`, Buffer.alloc(300, 0x41))).statusCode).toBe(400);
    const f = (await pm.upload(`/api/projects/${A}/list/file?name=${encodeURIComponent('清单.pdf')}`, PDF)).json().id;
    expect((await detail()).files).toMatchObject([{ id: f, name: '清单.pdf', mime: 'application/pdf' }]);
    for (const c of [gm, buyer, finance, keeper, pm]) expect((await c.get(`/api/attachments/${f}`)).statusCode).toBe(200);
    for (const c of [pm2, staff]) expect((await c.get(`/api/attachments/${f}`)).statusCode).toBe(404);
  });

  it('填错的说清楚是哪一行；重复点只存一次；别人先改过的不能盖掉', async () => {
    const err = async (items: Row[], base = 1) => (await save(items, base)).json().error as string;
    expect(await err([])).toContain('还没有材料');
    expect(await err([{ name: '电缆', unit: '米', quantity: '1' }, { name: '', unit: '米', quantity: '1' }])).toBe('第 2 行没有填名称');
    expect(await err([{ name: '电缆', unit: '', quantity: '1' }])).toBe('第 1 行"电缆"没有填单位');
    for (const q of ['', '0', '-1', '1.2345', '很多']) expect(await err([{ name: '电缆', unit: '米', quantity: q }])).toContain('大于 0');
    expect(await err([{ name: '桥架甲', unit: '米', quantity: '1' }, { name: '桥架 甲', unit: '米', quantity: '2' }])).toContain('第 1 行和第 2 行是同一种');
    // 物资库按米，清单按卷
    const m = (await staff.post('/api/materials', { name: '网线', spec: '六类', category: '其他', priceUnit: '米' })).json().id;
    expect(await err([{ name: '网线', spec: '六类', unit: '卷', quantity: '2' }])).toContain('换算成"米"');
    expect(await err([{ materialId: m, name: '随便叫什么', unit: '卷', quantity: '2' }])).toContain('按"米"算库存');
    expect(await err([{ materialId: 999999, name: '电缆', unit: '米', quantity: '2' }])).toContain('找不到');
    expect((await detail()).list.version).toBe(1);
    // 没存成的，不能把新物资留在物资库里
    expect(await ctx.db.selectFrom('materials').select('id').where('name', '=', '桥架甲').execute()).toEqual([]);

    expect((await save([{ name: '电缆', unit: '米', quantity: '1' }], 0)).statusCode).toBe(409);
    const rows = [{ name: '网线', spec: '六类', unit: '米', quantity: '10' }];
    const rs = await Promise.all([1, 2, 3].map(() => save(rows, 0, pm2, B, 'same-key-0001')));
    expect(rs.map((r) => r.json())).toEqual([{ version: 1 }, { version: 1 }, { version: 1 }]);
    const two = await Promise.all([save(rows, 1, pm2, B), save(rows, 1, gm, B)]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await ctx.db.selectFrom('project_lists').select('version').where('project_id', '=', B).orderBy('version').execute()).toEqual([{ version: 1 }, { version: 2 }]);
  });

  it('结束的项目不能改清单', async () => {
    const c = (await buyer.post('/api/projects', { name: 'C 屋顶' })).json().id;
    await buyer.post(`/api/projects/${c}/end`);
    expect((await save([{ name: '电缆', unit: '米', quantity: '1' }], 0, gm, c)).json().error).toContain('已经结束');
    expect((await gm.upload(`/api/projects/${c}/list/file`, PDF)).statusCode).toBe(400);
    expect((await detail(c)).can).toMatchObject({ editList: false, assign: false, issue: false });
  });
});

describe('按清单领用', () => {
  let cable = 0, foam = 0, clamp = 0;
  it('领了一部分、领够、领超；等确认的单独显示；退库减回去', async () => {
    cable = (await item('直流电缆（红，正极）')).materialId;
    foam = (await item('耐候密封胶')).materialId;
    clamp = (await staff.post('/api/materials', { name: '临时夹具', spec: '', category: '其他', priceUnit: '个' })).json().id;
    await setStock([[cable, '3000'], [foam, '500'], [clamp, '20']]);
    const one = await ask('issue', [[cable, '1000']]);
    expect(await item('直流电缆（红，正极）')).toMatchObject({ issued: '0', pending: '1000', state: 'none', stock: '3000' });
    await confirm(one);
    expect(await item('直流电缆（红，正极）')).toMatchObject({ issued: '1000', pending: '0', state: 'partial', stock: '2000' });
    await confirm(await ask('issue', [[cable, '1000'], [foam, '155']]));
    expect(await item('直流电缆（红，正极）')).toMatchObject({ issued: '2000', state: 'done', over: null });
    expect(await item('耐候密封胶')).toMatchObject({ issued: '155', state: 'done' });

    // 再领就超了：仓管确认时看得到，但不拦
    const more = await ask('issue', [[cable, '100.5'], [clamp, '3']]);
    const seen = (await keeper.get(`/api/stock/requests/${more}`)).json();
    expect(seen.items.map((i: any) => i.list)).toEqual([
      { inList: true, need: '2000', issued: '2000', over: '100.5' },
      { inList: false, need: null, issued: null, over: null },
    ]);
    await confirm(more);
    expect(await item('直流电缆（红，正极）')).toMatchObject({ issued: '2100.5', state: 'over', over: '100.5' });
    expect((await detail()).extra).toMatchObject([{ name: '临时夹具', unit: '个', issued: '3' }]);
    expect((await keeper.get(`/api/stock/requests/${more}`)).json().items[0].list).toBeNull();

    await confirm(await ask('return', [[cable, '1100.5'], [clamp, '3']]));
    expect(await item('直流电缆（红，正极）')).toMatchObject({ issued: '1000', state: 'partial' });
    expect((await detail()).extra).toEqual([]);
    // 别的项目领的不算在这个项目上
    await confirm(await ask('issue', [[cable, '50']], B));
    expect((await item('直流电缆（红，正极）')).issued).toBe('1000');
    expect((await detail(B)).extra).toMatchObject([{ issued: '50' }]);
    // 没有清单的项目不标
    const d = (await buyer.post('/api/projects', { name: 'D 厂房' })).json().id;
    expect((await keeper.get(`/api/stock/requests/${await ask('issue', [[cable, '1']], d)}`)).json().items[0].list).toBeNull();
  });

  it('改清单：旧的一版留着，领过的不受影响；不能删记录', async () => {
    const d = await detail();
    const rows = d.list.items.filter((i: any) => i.name !== '警示标识').map((i: any) => ({ materialId: i.materialId, group: i.group, name: i.name, spec: i.spec, unit: i.unit, quantity: i.name === '直流电缆（红，正极）' ? '900' : i.quantity }));
    expect((await save([...rows, { name: '临时夹具', unit: '个', quantity: '5' }], 1)).json()).toEqual({ version: 2 });
    expect(await item('直流电缆（红，正极）')).toMatchObject({ quantity: '900', issued: '1000', over: '100', state: 'over' });
    expect((await detail()).logs[0].note).toBe('第 2 版，共 15 种，新增 1 种，去掉 1 种，改数量 1 种');
    expect(await ctx.db.selectFrom('project_list_items as i').innerJoin('project_lists as l', 'l.id', 'i.list_id').select('i.quantity').where('l.project_id', '=', A).where('l.version', '=', 1).where('i.material_id', '=', cable).execute()).toEqual([{ quantity: '2000.000' }]);
    await expect(ctx.db.deleteFrom('project_lists').execute()).rejects.toThrow(/denied/);
    await expect(ctx.db.updateTable('project_list_items').set({ quantity: '1' }).execute()).rejects.toThrow(/denied/);
  });

  it('手动对到物资库里别的名字；再上传时还记得；物资合并后照样算', async () => {
    const real = (await staff.post('/api/materials', { name: '光伏组件', spec: 'JX-600N', category: '组件', priceUnit: 'W', stockUnit: '块', unitsPerStock: '600' })).json().id;
    let rows = (await detail()).list.items.map((i: any) => ({ ...i }));
    const fake = rows[0].materialId;
    rows[0].materialId = real;
    expect((await save(rows, 2)).statusCode).toBe(200);
    expect(await item('光伏组件')).toMatchObject({ materialId: real, materialName: '光伏组件 JX-600N' });
    const again = (await pm.upload(`/api/projects/${A}/list/read`, PDF)).json();
    expect(again.items[0].match).toMatchObject({ id: real, spec: 'JX-600N' });
    await setStock([[real, '100']]);
    await confirm(await ask('issue', [[real, '40']]));
    expect((await admin.post(`/api/materials/${real}/merge`, { intoId: fake })).statusCode).toBe(200);
    expect(await item('光伏组件')).toMatchObject({ materialId: fake, issued: '40', stock: '60', state: 'partial' });
    // 两行后来合并成同一种：先填满前一行
    const half = await detail();
    const [x, y] = [half.list.items.find((i: any) => i.name === '临时夹具').materialId, (await staff.post('/api/materials', { name: '临时夹具乙', spec: '', category: '其他', priceUnit: '个' })).json().id];
    rows = half.list.items.map((i: any) => ({ ...i }));
    expect((await save([...rows, { materialId: y, name: '临时夹具乙', unit: '个', quantity: '4' }], 3)).statusCode).toBe(200);
    expect((await admin.post(`/api/materials/${y}/merge`, { intoId: x })).statusCode).toBe(200);
    await confirm(await ask('issue', [[x, '7']]));
    const list = (await detail()).list.items;
    expect(list.filter((i: any) => i.materialId === x).map((i: any) => [i.name, i.issued, i.state])).toEqual([['临时夹具', '5', 'done'], ['临时夹具乙', '2', 'partial']]);
  });

  it('清单里在用的物资不能改库存单位', async () => {
    const m = (await item('防火泥')).materialId;
    const r = await buyer.put(`/api/materials/${m}`, { name: '防火泥', spec: '有机堵料', category: '其他', priceUnit: '袋', stockUnit: '袋', aliases: [], lowStock: '' });
    expect(r.json().error).toContain('用料清单');
  });
});

describe('采购单、领用和花费', () => {
  it('项目经理能看自己项目的单和领用，看不到别的项目，看不到收款账号；能提交采购，不能审批', async () => {
    const m = (await item('桥架支架')) ?? (await item('中压块'));
    const a = await order(A, m.materialId, '2.5', '100');
    const b = await order(B, m.materialId, '3', '100');
    const own = await order(B, m.materialId, '4', '10', {}, pm);
    const list = async (qs: string, c = pm) => (await c.get(`/api/orders?${qs}`)).json().items.map((o: any) => o.id);
    expect(await list('scope=all')).toEqual([a]);
    expect(await list('scope=all', pm2)).toEqual([own, b]);
    expect(await list('scope=mine')).toEqual([own]);
    expect(await list(`scope=all&project=${A}`, gm)).toEqual([a]);
    expect(await list(`scope=all&project=${B}`)).toEqual([]);
    expect((await staff.get('/api/orders?scope=all')).statusCode).toBe(403);
    expect((await pm.get(`/api/orders/${b}`)).statusCode).toBe(404);
    expect((await pm.get(`/api/orders/${a}`)).json().order).toMatchObject({ total: '250.00' });
    expect((await pm.post(`/api/orders/${a}/approve`, { version: 1 })).statusCode).toBe(403);
    expect((await pm.post(`/api/orders/${a}/void`, { reason: '不要了' })).statusCode).toBe(403);
    await approve(a);
    await pay(a);
    const p = (await pm.get(`/api/orders/${a}`)).json().payment;
    expect(p).toMatchObject({ amount: '250.00', account: null, receipts: null });

    // 草稿别人看不到
    const draft = (await staff.post('/api/orders', { clientKey: `draft-key-${++seq}`, content: { projectId: A, supplierId: null, items: [], freight: '0', discount: '0', expectedOn: null, deliveryType: 'warehouse', address: '', receiver: '', remark: '', urgent: false, urgentReason: '' } })).json().id;
    expect((await pm.get(`/api/orders/${draft}`)).statusCode).toBe(404);

    const mine = (await pm.get('/api/stock/requests?scope=all')).json().items;
    expect(mine.length).toBeGreaterThan(0);
    expect(new Set(mine.map((r: any) => r.project))).toEqual(new Set(['A 厂房']));
    expect((await pm.get(`/api/stock/requests/${mine[0].id}`)).statusCode).toBe(200);
    const theirs = (await pm2.get('/api/stock/requests?scope=all')).json().items;
    expect(new Set(theirs.map((r: any) => r.project))).toEqual(new Set(['B 车棚']));
    expect((await pm.get(`/api/stock/requests/${theirs[0].id}`)).statusCode).toBe(404);
    expect((await pm.post(`/api/stock/requests/${mine[0].id}/confirm`)).statusCode).toBe(403);
    expect((await gm.get(`/api/stock/requests?scope=all&project=${B}`)).json().items.every((r: any) => r.project === 'B 车棚')).toBe(true);
    expect((await pm.get('/api/stats')).statusCode).toBe(403);
  });

  it('直接送到现场的，验收后算领用', async () => {
    const m = await item('自攻自钻螺丝');
    const o = await order(A, m.materialId, '0.1', '850', { deliveryType: 'site', address: 'A 厂房门口' });
    await approve(o);
    await pay(o);
    const d = (await staff.get(`/api/orders/${o}`)).json();
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(40)]);
    const photo = (await staff.upload(`/api/orders/${o}/photos?name=a.jpg`, jpg)).json().id;
    const r = await staff.post(`/api/orders/${o}/deliveries`, { clientKey: `delivery-key-${++seq}`, deliveredOn: today, deliveryType: 'site', remark: '', photoIds: [photo], items: [{ itemId: d.receiving.items[0].id, received: '850', accepted: '850', reason: '' }] });
    expect(r.statusCode).toBe(200);
    expect(await item('自攻自钻螺丝')).toMatchObject({ issued: '850', state: 'partial', stock: '0' });
  });

  it('花费只有总经理、管理员、财务能看：付款减退款，加上挂在项目上的费用', async () => {
    const fee = (await staff.post('/api/expenses', { clientKey: `expense-key-${++seq}`, type: 'reimburse', projectId: A, reason: '买零件', occurredOn: today, amount: '66.5' })).json();
    expect((await gm.post(`/api/expenses/${fee.id}/approve`, { version: 1 })).statusCode).toBe(200);
    expect((await detail()).spending.expenses).toBe('0.00');
    expect((await finance.post(`/api/expenses/${fee.id}/pay`, { version: 2, paidOn: today })).statusCode).toBe(200);
    const waiting = await order(A, (await item('中压块')).materialId, '1', '100');
    await approve(waiting);
    await order(A, (await item('中压块')).materialId, '9', '100');
    for (const c of [gm, admin, finance]) expect((await detail(A, c)).spending).toEqual({ orders: 3, approved: '435.00', paid: '335.00', expenses: '66.50', total: '401.50', used: expect.any(String), unpriced: expect.any(Number) });
    for (const c of [pm, buyer, keeper]) expect((await detail(A, c)).spending).toBeNull();
    const text = JSON.stringify(await detail(A, pm));
    expect(text).not.toContain('401.50');
    expect((await detail(A, pm)).managers).toBeNull();
  });
});

describe('按清单采购，和清单比一比', () => {
  let C = 0;
  let cable = 0, box = 0;
  const receive = async (o: number, quantity: string, c = keeper) => {
    const d = (await c.get(`/api/orders/${o}`)).json();
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(40)]);
    const photo = (await c.upload(`/api/orders/${o}/photos?name=a.jpg`, jpg)).json().id;
    const r = await c.post(`/api/orders/${o}/deliveries`, { clientKey: `delivery-key-${++seq}`, deliveredOn: today, deliveryType: 'warehouse', remark: '', photoIds: [photo], items: [{ itemId: d.receiving.items[0].id, received: quantity, accepted: quantity, reason: '' }] });
    expect(r.statusCode).toBe(200);
  };
  const row = async (name = '光伏线') => item(name, C);
  const numbers = async () => {
    const i = await row();
    return [i.bought, i.coming, i.issued, i.short, i.overBought];
  };

  it('已买、没到、还差多少：等审批的、交给采购员的也算；驳回、作废的不算；领走的和买来的不重复算', async () => {
    C = (await gm.post('/api/projects', { name: 'E 屋顶二期' })).json().id;
    await gm.post(`/api/projects/${C}/manager`, { userId: pmId });
    await save([{ name: '光伏线', spec: '红', unit: '米', quantity: '1000' }, { name: '汇流箱', unit: '台', quantity: '2' }], 0, pm, C);
    cable = (await row()).materialId;
    box = (await row('汇流箱')).materialId;
    expect(await numbers()).toEqual(['0', '0', '0', '1000', null]);
    const a = await order(C, cable, '2', '300');
    expect(await numbers()).toEqual(['300', '300', '0', '700', null]);
    await approve(a);
    await pay(a);
    await receive(a, '100');
    expect(await numbers()).toEqual(['300', '200', '0', '700', null]);
    await receive(a, '200');
    await confirm(await ask('issue', [[cable, '250']], C));
    expect(await numbers()).toEqual(['300', '0', '250', '700', null]);

    // 交给采购员补充的，还没正式明细
    const content = { projectId: C, supplierId: null, items: [{ materialId: cable, unitPrice: '', quantity: '50', unitKey: '' }], freight: '0', discount: '0', expectedOn: null, deliveryType: 'warehouse', address: '', receiver: '', remark: '', urgent: false, urgentReason: '' };
    const h = (await pm.post('/api/orders', { clientKey: `order-key-${++seq}`, content })).json();
    expect((await pm.post(`/api/orders/${h.id}/handoff`, { rev: 1, content })).statusCode).toBe(200);
    expect(await numbers()).toEqual(['350', '50', '250', '650', null]);
    await gm.post(`/api/orders/${h.id}/void`, { reason: '不要了' });
    const b = await order(C, cable, '2', '10');
    await gm.post(`/api/orders/${b}/reject`, { version: 1, reason: '贵' });
    expect(await numbers()).toEqual(['300', '0', '250', '700', null]);

    // 从仓库备货领的，没给这个项目买过，也不用再买
    await setStock([[cable, '900']]);
    await confirm(await ask('issue', [[cable, '150']], C));
    expect(await numbers()).toEqual(['300', '0', '400', '600', null]);
  });

  it('审批时标出买多了、不在清单里的；没有清单的项目不标', async () => {
    const other = (await staff.post('/api/materials', { name: '扳手', spec: '', category: '其他', priceUnit: '把' })).json().id;
    const ok = await order(C, cable, '2', '600');
    const over = await order(C, box, '900', '3');
    const outside = await order(C, other, '30', '1');
    const bare = (await gm.post('/api/projects', { name: '没清单的项目' })).json().id;
    const plain = await order(bare, box, '900', '3');
    const note = async (id: number) => (await gm.get(`/api/orders/${id}`)).json().items[0].list;
    expect(await note(ok)).toEqual({ inList: true, need: '1000', have: '400', over: null });
    expect(await note(over)).toEqual({ inList: true, need: '2', have: '0', over: '1' });
    expect(await note(outside)).toEqual({ inList: false, need: null, have: null, over: null });
    expect(await note(plain)).toBeNull();
    const pending = (await gm.get('/api/orders/pending')).json().items;
    expect([ok, over, outside, plain].map((id) => pending.find((o: any) => o.id === id).overList)).toEqual([false, true, false, false]);
    expect(await row('汇流箱')).toMatchObject({ bought: '3', short: '0', overBought: '1' });
    await approve(over);
    expect(await note(over)).toBeNull();
  });

  it('用料价值按平均买价算，没有买价的另外说明；看不到花费的人也看不到', async () => {
    // 光伏线领了 400 米：批准过的 300 米 600 元，平均 2 元
    await setStock([[box, '5']]);
    const nail = (await staff.post('/api/materials', { name: '没买过的', spec: '', category: '其他', priceUnit: '个' })).json().id;
    const old = (await staff.post('/api/materials', { name: '以前买的组件', spec: '600W', category: '组件', priceUnit: 'W', stockUnit: '块', unitsPerStock: '600' })).json().id;
    const batch = await ctx.db.insertInto('import_batches').values({ type: 'prices', file_name: 'x.xlsx', total_rows: 1, success_rows: 1, skipped_rows: 0, failed_rows: 0, imported_by: pmId } as any).executeTakeFirstOrThrow();
    for (const unit_price of ['0.7', '0.8']) await ctx.db.insertInto('imported_prices').values({ batch_id: Number(batch.insertId), material_id: old, supplier_id: supplier, purchased_on: '2026-01-01', unit_price } as any).execute();
    await setStock([[nail, '5'], [old, '10']]);
    expect((await detail(C)).spending).toMatchObject({ used: '800.00', unpriced: 0 });
    await confirm(await ask('issue', [[nail, '1'], [old, '2']], C));
    // 2 块 × 600 瓦 × 0.75 = 900
    expect((await detail(C)).spending).toMatchObject({ used: '1700.00', unpriced: 1 });
    await confirm(await ask('return', [[cable, '100']], C));
    expect((await detail(C)).spending.used).toBe('1500.00');
    expect(JSON.stringify(await detail(C, pm))).not.toContain('1500.00');
  });

  it('还有没办完的单，结束项目前先提醒；确认后可以结束', async () => {
    await ask('issue', [[box, '1']], C);
    const r = await buyer.post(`/api/projects/${C}/end`);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain('还有 2 张采购单没批、1 张没付款、1 张领用或退库没确认');
    expect((await detail(C)).project.status).toBe('active');
    expect((await buyer.post(`/api/projects/${C}/end`, { confirmed: true })).statusCode).toBe(200);
    expect((await detail(C)).project.status).toBe('ended');
    expect((await buyer.post(`/api/projects/${C}/reopen`)).statusCode).toBe(200);
  });
});

describe('合同不给仓管和项目经理看', () => {
  it('自己提交的能看，别人提交的只知道没有权限', async () => {
    const o = await order(A, (await item('中压块')).materialId, '1', '7');
    const pdf = Buffer.from('%PDF-1.4 test contract content');
    const fid = (await staff.upload(`/api/orders/${o}/files?name=a.pdf`, pdf)).json().id;
    await approve(o);
    await pay(o);
    for (const c of [staff, gm, admin, buyer, finance]) {
      expect((await c.get(`/api/orders/${o}`)).json().files).toHaveLength(1);
      expect((await c.get(`/api/attachments/${fid}`)).statusCode).toBe(200);
    }
    for (const c of [keeper, pm]) {
      expect((await c.get(`/api/orders/${o}`)).json().files).toBeNull();
      expect((await c.get(`/api/attachments/${fid}`)).statusCode).toBe(404);
    }
    const own = await order(A, (await item('中压块')).materialId, '1', '8', {}, pm);
    const mine = (await pm.upload(`/api/orders/${own}/files?name=a.pdf`, pdf)).json().id;
    expect((await pm.get(`/api/attachments/${mine}`)).statusCode).toBe(200);
  });
});

describe('员工停用以后', () => {
  it('停用前列出没办完的事；停用后总经理和管理员接着办，别人不行；恢复以后还给他', async () => {
    const id = await createUser(ctx.db, { name: '老吴', phone: '13800000011', roles: ['pm'] });
    const wu = new Client(ctx.app, '10.0.0.9');
    await wu.login('13800000011');
    const D = (await gm.post('/api/projects', { name: 'D 停车场' })).json().id;
    await gm.post(`/api/projects/${D}/manager`, { userId: id });
    const m = (await item('中压块')).materialId;
    const paid = await order(D, m, '1', '20', {}, wu);
    await approve(paid);
    await pay(paid);
    const bad = await order(D, m, '1', '30', {}, wu);
    await gm.post(`/api/orders/${bad}/reject`, { version: 1, reason: '贵' });
    const waiting = await order(D, m, '1', '40', {}, wu);
    const adv = (await wu.post('/api/expenses', { clientKey: `expense-key-${++seq}`, type: 'advance', projectId: D, reason: '开工', occurredOn: null, amount: '3000' })).json().id;
    await gm.post(`/api/expenses/${adv}/approve`, { version: 1 });
    await finance.post(`/api/expenses/${adv}/pay`, { version: 2, paidOn: today });

    const left = async () => (await admin.get(`/api/admin/users/${id}`)).json().unfinished;
    expect((await left()).map((x: any) => x.title)).toEqual(['采购单：中压块 20 套', '采购单：中压块 30 套', '预支 3000.00 元', '项目：D 停车场']);
    const todo = async (c: Client) => (await c.get('/api/todos')).json().items.filter((t: any) => t.key.startsWith('takeover'));
    expect(await todo(gm)).toEqual([]);
    // 他还在的时候，总经理不能替他报销
    expect((await gm.post(`/api/expenses/${adv}/settle`, { version: 3, amount: '2900' })).statusCode).toBe(403);
    expect((await admin.post(`/api/admin/users/${id}/disable`)).statusCode).toBe(200);

    for (const c of [gm, admin]) expect(await todo(c)).toMatchObject([{ title: '老吴已停用，还有 4 件事没办完', link: `/admin/users/${id}` }]);
    for (const c of [buyer, finance, keeper, pm]) expect(await todo(c)).toEqual([]);
    expect((await detail(D)).project).toMatchObject({ manager: null, managerId: null });
    expect((await gm.get('/api/projects?all=1')).json().items.find((p: any) => p.id === D).manager).toBeNull();

    expect((await gm.get(`/api/expenses/${adv}`)).json().can).toMatchObject({ settle: true, files: true, edit: false });
    expect((await finance.post(`/api/expenses/${adv}/settle`, { version: 3, amount: '2900' })).statusCode).toBe(403);
    expect((await gm.post(`/api/expenses/${adv}/settle`, { version: 3, amount: '2900' })).statusCode).toBe(200);
    const can = async (o: number, c = gm) => (await c.get(`/api/orders/${o}`)).json().can;
    expect(await can(paid)).toMatchObject({ receive: true, invoices: true, delivery: true, rate: false });
    expect(await can(bad)).toMatchObject({ edit: true, void: true });
    expect(await can(waiting)).toMatchObject({ approve: true, revise: false });
    expect(await can(paid, finance)).toMatchObject({ receive: false });
    await gm.post(`/api/projects/${D}/manager`, { userId: pmId });
    await gm.post(`/api/orders/${bad}/void`, { reason: '人走了' });
    expect((await left()).map((x: any) => x.title)).toEqual(['采购单：中压块 20 套']);

    await admin.post(`/api/admin/users/${id}/enable`);
    expect(await todo(gm)).toEqual([]);
    expect(await can(paid)).toMatchObject({ receive: false });
  });

  it('取消项目经理岗位后，项目上不再显示他的名字', async () => {
    const D = (await gm.get('/api/projects?all=1')).json().items.find((p: any) => p.name === 'D 停车场');
    expect(D.manager).toBe('项目经理甲');
    await admin.put(`/api/admin/users/${pmId}/roles`, { roles: [] });
    expect((await detail(D.id)).project).toMatchObject({ manager: null, managerId: null });
    await admin.put(`/api/admin/users/${pmId}/roles`, { roles: ['pm'] });
    expect((await detail(D.id)).project.manager).toBe('项目经理甲');
  });
});
