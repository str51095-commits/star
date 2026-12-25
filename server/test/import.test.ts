import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, todayCN } from '../src/lib/dates.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

let ctx: Ctx;
let buyer: Client, staff: Client, admin: Client;
beforeAll(async () => {
  ctx = await setup();
  await createUser(ctx.db, { name: '采购', phone: '13800000002', roles: ['buyer'] });
  await createUser(ctx.db, { name: '员工', phone: '13800000005' });
  await createUser(ctx.db, { name: '管理员', phone: '13800000001', roles: ['admin'] });
  admin = new Client(ctx.app);
  await admin.login('13800000001');
  buyer = new Client(ctx.app);
  await buyer.login('13800000002');
  staff = new Client(ctx.app);
  await staff.login('13800000005');
});
afterAll(() => ctx.close());

type Rows = unknown[][];
async function book(sheets: Record<string, Rows>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) wb.addWorksheet(name).addRows(rows);
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}
const check = (f: Buffer) => buyer.upload('/api/imports?name=a.xlsx', f);
const commit = (f: Buffer) => buyer.upload('/api/imports?mode=commit&name=a.xlsx', f);
const count = async (t: 'suppliers' | 'materials' | 'imported_prices' | 'import_batches') =>
  (await ctx.db.selectFrom(t).select('id').execute()).length;

describe('模板', () => {
  it('能下载；空模板提示没有内容；没权限的人不能用', async () => {
    expect((await staff.get('/api/imports/template')).statusCode).toBe(403);
    expect((await staff.upload('/api/imports', Buffer.from('x'))).statusCode).toBe(403);
    const t = await buyer.get('/api/imports/template');
    expect(t.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['填写说明', '供应商', '物资', '历史价格']);
    const empty = await check(t.rawPayload);
    expect(empty.statusCode).toBe(400);
    // 往模板里填一行就能导入
    wb.getWorksheet('历史价格')!.addRow(['2025-01-02', '模板公司', '模板物资', '', '台', 100]);
    const filled = await check(Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer));
    expect(filled.json().sheets[0]).toMatchObject({ type: 'prices', success: 1, errors: [] });
  });
  it('不是 Excel、旧格式、太大的文件有中文提示', async () => {
    expect((await check(Buffer.from('hello world, not excel'))).json().error).toContain('.xlsx');
    expect((await check(Buffer.from('d0cf11e0a1b11ae10000', 'hex'))).json().error).toContain('另存为');
    const big = await check(Buffer.alloc(3 * 1024 * 1024));
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toContain('2MB');
  });
});

describe('导入', () => {
  let file: Buffer;
  it('只检查时什么都不写；确认后写入；再导一次全部跳过', async () => {
    file = await book({
      供应商: [
        ['公司全称*', '联系人', '电话', '统一社会信用代码', '开票信息'],
        ['银川甲电缆有限公司', '王', 13900000000, '91640100MA76ABCD1X', ''],
        ['乙公司', '', '', '91640100MA76ABCD1X', ''],
        ['丙公司', '', '', '', '账号 6222021234567890123'],
        ['', '李', '', '', ''],
      ],
      物资: [
        ['物资名称*', '规格型号', '分类', '计价单位*', '库存单位', '换算', '别名', '低库存线'],
        ['单晶组件', '550W', '组件', 'w', '块', 550, '光伏板、太阳能板', 20],
        ['逆变器', '110kW', '逆变器', '台', '', '', '', ''],
        ['支架', 'C型钢', '支架', '千克', '根', '', '', ''],
      ],
      历史价格: [
        ['采购日期*', '供应商*', '物资名称*', '规格型号', '计价单位', '含税单价*', '数量', '项目'],
        [new Date(Date.UTC(2026, 2, 15)), '银川甲电缆有限公司', '单晶组件', '550w', '元/W', 0.1 + 0.2, 55000, 'A 项目'],
        ['2026年1月5日', '新来的公司', '电力电缆', 'YJV22-3×95', '米', '55.90', 500.5, ''],
        ['2026/2/5', '新来的公司', '电力电缆', 'YJV22-3*95', '', '58.4', '', ''],
        ['2026/2/30', '新来的公司', '电力电缆', 'YJV22-3*95', '', '58.4', '', ''],
        [addDays(todayCN(), 1), '新来的公司', '电力电缆', 'YJV22-3*95', '', '58.4', '', ''],
        ['2026/2/5', '不该建的公司', '电力电缆', 'YJV22-3*95', '千米', '58.4', '', ''],
        ['2026/2/5', '不该建的公司', '没写单位的物资', '', '', '58.4', '', ''],
        ['2026/2/5', '新来的公司', '单晶组件', '550W', '', '-1', '', ''],
      ],
    });
    const dry = await check(file);
    expect(dry.statusCode).toBe(200);
    const r = dry.json();
    expect(r.committed).toBe(false);
    expect(await count('suppliers')).toBe(0);
    expect(await count('import_batches')).toBe(0);
    expect(r.sheets.map((s: any) => [s.type, s.total, s.success, s.skipped, s.errors.map((e: any) => e.row)])).toEqual([
      ['suppliers', 4, 1, 0, [3, 4, 5]],
      ['materials', 3, 2, 0, [4]],
      ['prices', 8, 3, 0, [5, 6, 7, 8, 9]],
    ]);
    expect(r.autoSuppliers).toEqual(['新来的公司']);
    expect(r.autoMaterials).toEqual(['电力电缆 YJV22-3×95（按米计价）']);

    const done = (await commit(file)).json();
    expect({ ...done, committed: false }).toEqual(r);
    expect([await count('suppliers'), await count('materials'), await count('imported_prices'), await count('import_batches')]).toEqual([2, 3, 3, 3]);

    const again = (await commit(file)).json();
    expect(again.sheets.map((s: any) => [s.success, s.skipped])).toEqual([[0, 1], [0, 2], [0, 3]]);
    expect(await count('imported_prices')).toBe(3);
  });

  it('导入的价格马上能看到对比，精度没丢', async () => {
    const list = (await staff.get('/api/materials?q=gfb')).json().items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: '单晶组件', lastPrice: '0.30', stockUnit: '块' });
    const d = (await staff.get(`/api/materials/${list[0].id}`)).json();
    expect(d.prices[0]).toMatchObject({ date: '2026-03-15', supplier: '银川甲电缆有限公司', project: 'A 项目', quantity: '55000' });
    const cable = (await staff.get('/api/materials?q=dldl')).json().items[0].id;
    const both = (await staff.get(`/api/materials/${cable}`)).json();
    expect(both.stats).toMatchObject({ count: 2, min: '55.90', avg: '57.15', last: { unitPrice: '58.40' } });
    const none = (await staff.get(`/api/materials/${cable}?supplierId=${d.suppliers[0].id}`)).json();
    expect(none).toMatchObject({ stats: null, prices: [], suppliers: both.suppliers, material: { priceUnitLocked: true } });
    const sup = (await buyer.get('/api/suppliers?q=yc')).json().items[0];
    expect(sup.status).toBe('normal');
    expect((await buyer.get(`/api/suppliers/${sup.id}`)).json().prices).toHaveLength(1);
  });

  it('供应商表、物资表里有问题的，价格表不会偷偷建一条缺资料的', async () => {
    const f = await book({
      供应商: [['公司全称', '电话'], ['坏电话公司', 'abc']],
      物资: [['物资名称', '规格型号', '计价单位', '库存单位', '换算'], ['双面组件', '600W', 'W', '块', '']],
      历史价格: [['日期', '供应商', '名称', '规格', '单位', '单价'], ['2025-05-05', '坏电话公司', '桥架', '100', '米', 9], ['2025-05-05', '好公司', '双面组件', '600W', 'W', 0.7]],
    });
    const r = (await check(f)).json();
    expect(r.sheets.map((s: any) => s.success)).toEqual([0, 0, 0]);
    expect(r.sheets[2].errors.map((e: any) => e.message)).toEqual([expect.stringContaining('坏电话公司'), expect.stringContaining('双面组件 600W')]);
    expect(r.autoSuppliers).toEqual([]);
  });

  it('连点两次"导入"只算一次', async () => {
    const f = await book({ 历史价格: [['日期', '供应商', '名称', '规格', '单位', '单价'], ['2025-05-05', '连点公司', '桥架', '200', '米', 12.5], ['2025-05-05', '连点公司', '桥架', '200', '米', 12.5]] });
    const before = await count('imported_prices');
    const [a, b] = await Promise.all([commit(f), commit(f)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    // 同一文件里两行一样的算两次采购；重复提交不再增加
    expect(await count('imported_prices')).toBe(before + 2);
  });

  it('自己的表：上面有大标题、列名叫法不同也能认', async () => {
    const f = await book({ Sheet1: [['2024 年采购台账'], ['序号', '购买日期', '供货单位', '品名', '型号', '单位', '单价（元）', '采购数量'], [1, '20240301', '台账公司', '螺栓', 'M8', '套', '1.2', 100]] });
    expect((await check(f)).json().sheets[0]).toMatchObject({ type: 'prices', total: 1, success: 1 });
    const miss = await book({ 历史价格: [['日期', '供应商'], ['2024-03-01', 'x']] });
    expect((await check(miss)).json().error).toContain('含税单价');
  });

  it('导入记录和出错明细', async () => {
    const list = (await buyer.get('/api/imports')).json().items;
    const p = list.find((x: any) => x.failed === 5);
    expect(p).toMatchObject({ typeLabel: '历史价格', by: '采购', total: 8 });
    expect((await buyer.get(`/api/imports/${p.id}/errors`)).json().errors[0].row).toBe(5);
  });

  it('作废这次导入：只有管理员能作废，价格不再参与对比，记录保留，改好后能重新导入', async () => {
    const make = (unit: string, price: number) =>
      book({ 历史价格: [['日期', '供应商', '名称', '规格', '单位', '单价'], ['2025-06-01', '作废测试公司', '接地扁钢', '40x4', unit, price], ['2025-06-02', '作废测试公司', '接地扁钢', '40x4', unit, price]] });
    // 另一次正常的导入，不能受影响
    const keep = await book({ 历史价格: [['日期', '供应商', '名称', '规格', '单位', '单价'], ['2025-06-01', '作废测试公司', '接地圆钢', '10', '米', 8]] });
    await commit(keep);
    await commit(await make('千克', 999));
    const items = async (c: Client) => (await c.get('/api/imports')).json().items;
    const batch = (await items(admin))[0];
    expect(batch).toMatchObject({ typeLabel: '历史价格', success: 2, canVoid: true, voidedAt: null });
    expect((await items(buyer))[0].canVoid).toBe(false);
    const url = `/api/imports/${batch.id}/void`;
    expect((await buyer.post(url)).statusCode).toBe(403);
    expect((await staff.post(url)).statusCode).toBe(403);
    expect((await admin.post('/api/imports/999999/void')).statusCode).toBe(404);
    const supplierBatch = (await items(admin)).find((x: any) => x.typeLabel === '供应商');
    expect((await admin.post(`/api/imports/${supplierBatch.id}/void`)).statusCode).toBe(400);

    const before = await count('imported_prices');
    // 连点两次只作废一次
    const codes = (await Promise.all([admin.post(url), admin.post(url)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    expect(await count('imported_prices')).toBe(before);
    expect((await items(buyer))[0]).toMatchObject({ voidedBy: '管理员', canVoid: false, success: 2 });
    const log = await ctx.db.selectFrom('operation_logs').select(['target_id', 'detail']).where('target_type', '=', 'import').where('action', '=', 'void').execute();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ target_id: String(batch.id), detail: { prices: 2 } });

    const find = async (q: string) => (await buyer.get(`/api/materials?q=${encodeURIComponent(q)}`)).json().items[0];
    const m = await find('接地扁钢');
    expect(m.lastPrice).toBeNull();
    const d = (await buyer.get(`/api/materials/${m.id}`)).json();
    expect(d).toMatchObject({ stats: null, prices: [], material: { priceUnitLocked: false } });
    const sup = (await buyer.get(`/api/suppliers?q=${encodeURIComponent('作废测试')}`)).json().items[0];
    expect((await buyer.get(`/api/suppliers/${sup.id}`)).json().prices).toHaveLength(1);
    expect((await find('接地圆钢')).lastPrice).toBe('8.00');

    // 单位写错的，作废后可以改计价单位，再导入正确的
    const put = await buyer.put(`/api/materials/${m.id}`, { name: '接地扁钢', spec: '40x4', category: '其他', priceUnit: '米', stockUnit: '米', unitsPerStock: '1', aliases: [], lowStock: '' });
    expect(put.statusCode).toBe(200);
    expect((await commit(await make('米', 12))).json().sheets[0]).toMatchObject({ success: 2, skipped: 0 });
    expect((await find('接地扁钢')).lastPrice).toBe('12.00');
    // 同一个错误文件作废后再导，不会被当成"已经有了"
    const last = (await items(admin))[0];
    await admin.post(`/api/imports/${last.id}/void`);
    expect((await check(await make('米', 12))).json().sheets[0]).toMatchObject({ success: 2, skipped: 0 });
  });

  it('5000 行能导入', async () => {
    const rows: Rows = [['采购日期', '供应商', '物资名称', '规格型号', '计价单位', '含税单价', '数量']];
    for (let i = 0; i < 5000; i++) rows.push([addDays('2020-01-01', i % 1800), `供应商${i % 40}`, '批量物资', `规格${i % 300}`, '个', (i + 1) / 100, i + 1]);
    const t = Date.now();
    const r = await commit(await book({ 历史价格: rows }));
    console.log('5000 行用时', Date.now() - t, 'ms');
    expect(r.json().sheets[0].success).toBe(5000);
  }, 60000);
});
