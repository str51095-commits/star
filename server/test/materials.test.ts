import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { fromScaled, toScaled } from '../src/lib/decimal.js';
import { initials, materialKey, normalizeUnit, supplierKey } from '../src/lib/text.js';
import { looksLikeBankAccount } from '../src/suppliers/service.js';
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
let noCos: Ctx['app'];
let admin: Client, buyer: Client, gm: Client, wh: Client, staff: Client;
const phones = { admin: '13800000001', buyer: '13800000002', gm: '13800000003', warehouse: '13800000004', staff: '13800000005' };

beforeAll(async () => {
  ctx = await setup({}, memory);
  for (const [role, phone] of Object.entries(phones)) {
    await createUser(ctx.db, { name: role, phone, roles: role === 'staff' ? [] : [role as 'admin'] });
  }
  const { buildApp } = await import('../src/app.js');
  noCos = await buildApp({ config: ctx.config, db: ctx.db, storage: null });
  [admin, buyer, gm, wh, staff] = await Promise.all(
    Object.values(phones).map(async (p) => {
      const c = new Client(ctx.app);
      await c.login(p);
      return c;
    }),
  ) as [Client, Client, Client, Client, Client];
});
afterAll(async () => {
  await noCos.close();
  await ctx.close();
});

describe('小工具', () => {
  it('定点小数不丢精度', () => {
    expect(toScaled('0.852300', 6)).toBe(852300n);
    expect(toScaled('1,234.5', 6)).toBe(1234500000n);
    expect(toScaled('0.1234567', 6)).toBeNull();
    expect(toScaled('-1', 6)).toBeNull();
    expect(toScaled('1e3', 6)).toBeNull();
    expect(fromScaled(58200000n, 6, 2)).toBe('58.20');
    expect(fromScaled(5n, 6)).toBe('0.000005');
  });
  it('查重写法和拼音', () => {
    expect(materialKey('YJV22－3 × 95')).toBe(materialKey('yjv22-3*95'));
    expect(supplierKey('宁夏 某某（银川）公司')).toBe(supplierKey('宁夏某某(银川)公司'));
    expect(initials('电力电缆')).toBe('dldl');
    expect(normalizeUnit('元/w')).toBe('W');
  });
  it('认得出银行账号，但不误伤税号和手机号', () => {
    expect(looksLikeBankAccount('工行 6222 0212 3456 7890 123')).toBe(true);
    expect(looksLikeBankAccount('账号：105012345678')).toBe(true);
    expect(looksLikeBankAccount('税号 91640100MA76ABCD1X 电话 13900000000')).toBe(false);
    expect(looksLikeBankAccount('税号 916401007106543210')).toBe(false);
  });
});

describe('物资库', () => {
  let cable: number;

  it('没登录看不到；任何员工都能新增和搜索', async () => {
    expect((await new Client(ctx.app).get('/api/materials')).statusCode).toBe(401);
    const r = await staff.post('/api/materials', { name: '电力电缆', spec: 'YJV22-3×95', category: '电缆', priceUnit: '元/m' });
    expect(r.statusCode).toBe(200);
    cable = r.json().id;
    for (const q of ['电缆', 'dldl', 'DL', 'yjv22', '3*95', '95 电力', 'YJV22-3X95']) {
      const s = await staff.get(`/api/materials?q=${encodeURIComponent(q)}`);
      expect(s.json().items.map((x: { id: number }) => x.id), q).toEqual([cable]);
    }
    expect((await staff.get(`/api/materials?q=${encodeURIComponent('%')}`)).json().total).toBe(0);
    const d = (await staff.get(`/api/materials/${cable}`)).json();
    expect(d.material).toMatchObject({ priceUnit: '米', stockUnit: '米', unitsPerStock: '1' });
    expect(d.stats).toBeNull();
    expect(d.can).toEqual({ edit: false, merge: false });
  });

  it('名称规格一样的不能重复新增（写法不同也认得出）', async () => {
    const r = await buyer.post('/api/materials', { name: '电力 电缆', spec: 'yjv22-3*95', priceUnit: '米' });
    expect(r.statusCode).toBe(409);
    expect(r.json().existingId).toBe(cable);
  });

  it('计价单位和库存单位不同时必须填换算', async () => {
    const bad = await staff.post('/api/materials', { name: '单晶组件', spec: '550W', priceUnit: 'W', stockUnit: '块' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('1 块等于多少 W');
    for (const f of ['0', '-1', 'abc', '1.1234567']) {
      expect((await staff.post('/api/materials', { name: '单晶组件', spec: '550W', priceUnit: 'W', stockUnit: '块', unitsPerStock: f })).statusCode).toBe(400);
    }
    const ok = await staff.post('/api/materials', { name: '单晶组件', spec: '550W', category: '组件', priceUnit: '瓦', stockUnit: '块', unitsPerStock: '550' });
    expect(ok.statusCode).toBe(200);
    expect((await staff.get(`/api/materials/${ok.json().id}`)).json().material).toMatchObject({ priceUnit: 'W', stockUnit: '块', unitsPerStock: '550' });
  });

  it('编辑：普通员工不行，采购员、仓管、总经理、管理员可以；别名能搜到', async () => {
    const body = { name: '电力电缆', spec: 'YJV22-3×95', category: '电缆', priceUnit: '米', aliases: ['铠装电缆'], lowStock: '100' };
    expect((await staff.put(`/api/materials/${cable}`, body)).statusCode).toBe(403);
    expect((await gm.put(`/api/materials/${cable}`, body)).statusCode).toBe(200);
    expect((await wh.put(`/api/materials/${cable}`, body)).statusCode).toBe(200);
    expect((await staff.get('/api/materials?q=kzdl')).json().total).toBe(1);
    // 去掉别名后搜不到，再加回来也没问题
    expect((await buyer.put(`/api/materials/${cable}`, { ...body, aliases: [] })).statusCode).toBe(200);
    expect((await staff.get('/api/materials?q=kzdl')).json().total).toBe(0);
    expect((await admin.put(`/api/materials/${cable}`, body)).statusCode).toBe(200);
    expect((await staff.get(`/api/materials/${cable}`)).json().material).toMatchObject({ aliases: ['铠装电缆'], lowStock: '100' });
  });

  it('合并：只有管理员；价格、别名归过去，旧名字不能再建', async () => {
    const dup = (await staff.post('/api/materials', { name: '铜芯电缆', spec: '3x95', priceUnit: '米' })).json().id;
    const other = (await staff.post('/api/materials', { name: '桥架', spec: '200', priceUnit: '根' })).json().id;
    const sup = (await staff.post('/api/suppliers', { name: '合并测试公司', contact: '张', phone: '13911112222' })).json().id;
    const uid = (await ctx.db.selectFrom('users').select('id').executeTakeFirstOrThrow()).id;
    const batch = await ctx.db
      .insertInto('import_batches')
      .values({ type: 'prices', file_name: 'x', total_rows: 1, success_rows: 1, skipped_rows: 0, failed_rows: 0, errors: null, imported_by: uid })
      .executeTakeFirstOrThrow();
    const price = (material_id: number, purchased_on: string, unit_price: string) =>
      ctx.db.insertInto('imported_prices').values({ batch_id: Number(batch.insertId), material_id, supplier_id: sup, purchased_on, unit_price }).execute();
    await price(cable, '2026-01-10', '54');
    await price(dup, '2026-03-10', '55.9');
    await price(dup, '2026-02-10', '58.400001');

    expect((await buyer.post(`/api/materials/${dup}/merge`, { intoId: cable })).statusCode).toBe(403);
    expect((await admin.post(`/api/materials/${dup}/merge`, { intoId: dup })).statusCode).toBe(400);
    const wrongUnit = await admin.post(`/api/materials/${other}/merge`, { intoId: cable });
    expect(wrongUnit.json().error).toContain('单位');
    expect((await admin.post(`/api/materials/${dup}/merge`, { intoId: cable })).statusCode).toBe(200);
    expect((await admin.post(`/api/materials/${dup}/merge`, { intoId: cable })).statusCode).toBe(400);

    const d = (await staff.get(`/api/materials/${cable}`)).json();
    expect(d.prices.map((p: { date: string }) => p.date)).toEqual(['2026-03-10', '2026-02-10', '2026-01-10']);
    expect(d.stats).toMatchObject({ count: 3, min: '54.00', avg: '56.10', last: { unitPrice: '55.90' } });
    expect(d.material.aliases).toEqual(['铠装电缆', '铜芯电缆 3x95']);
    expect((await staff.get(`/api/materials/${dup}`)).json()).toEqual({ mergedInto: cable });
    expect((await staff.get('/api/materials?q=txdl')).json().items.map((x: { id: number }) => x.id)).toEqual([cable]);
    const again = await staff.post('/api/materials', { name: '铜芯电缆', spec: '3x95', priceUnit: '米' });
    expect(again.statusCode).toBe(409);
    expect(again.json().existingId).toBe(cable);
  });

  it('有历史价格后不能改计价单位', async () => {
    const r = await buyer.put(`/api/materials/${cable}`, { name: '电力电缆', spec: 'YJV22-3×95', priceUnit: '千米' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('历史价格');
  });
});

describe('供应商', () => {
  let id: number;
  const base = { name: '银川某某电缆（集团）有限公司', contact: '王经理', phone: '0951-1234567' };

  it('任何员工能快速新增，但不能填其他资料；重名、重信用代码会拦住', async () => {
    expect((await staff.post('/api/suppliers', { ...base, address: 'x' })).statusCode).toBe(403);
    expect((await staff.post('/api/suppliers', { ...base, phone: '' })).statusCode).toBe(400);
    const r = await staff.post('/api/suppliers', base);
    expect(r.statusCode).toBe(200);
    id = r.json().id;
    expect((await staff.get(`/api/suppliers/${id}`)).json().supplier.status).toBe('new');
    const dup = await staff.post('/api/suppliers', { ...base, name: '银川某某电缆(集团) 有限公司' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().existingId).toBe(id);

    const code = '91640100MA76ABCD1X';
    expect((await staff.put(`/api/suppliers/${id}`, base)).statusCode).toBe(403);
    expect((await buyer.put(`/api/suppliers/${id}`, { ...base, creditCode: '123' })).statusCode).toBe(400);
    expect((await buyer.put(`/api/suppliers/${id}`, { ...base, creditCode: code.toLowerCase(), mainProducts: '电缆' })).statusCode).toBe(200);
    const dup2 = await buyer.post('/api/suppliers', { ...base, name: '另一家', creditCode: code });
    expect(dup2.statusCode).toBe(409);
    expect(dup2.json().error).toContain('信用代码');
  });

  it('档案里不能写银行账号', async () => {
    const r = await buyer.put(`/api/suppliers/${id}`, { ...base, invoiceInfo: '开户行：工行，账号 6222021234567890123' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('银行账号');
  });

  it('拼音能搜到', async () => {
    expect((await staff.get('/api/suppliers?q=mmdl')).json().items[0].id).toBe(id);
  });

  it('暂停、拉黑：只有总经理和管理员，必须写原因；恢复后没批准过的仍是新供应商', async () => {
    const url = `/api/suppliers/${id}/status`;
    expect((await buyer.post(url, { status: 'paused', reason: '质量' })).statusCode).toBe(403);
    expect((await gm.post(url, { status: 'paused', reason: ' ' })).statusCode).toBe(400);
    expect((await gm.post(url, { status: 'normal', reason: 'x' })).statusCode).toBe(400);
    expect((await gm.post(url, { status: 'blacklisted', reason: '多次延期' })).statusCode).toBe(200);
    const d = (await staff.get(`/api/suppliers/${id}`)).json();
    expect(d.supplier).toMatchObject({ status: 'blacklisted', statusReason: '多次延期', statusBy: 'gm' });
    expect(d.can).toEqual({ edit: false, setStatus: false });
    expect(d.prices).toBeNull();
    expect((await admin.post(url, { status: 'normal', reason: '已整改' })).statusCode).toBe(200);
    expect((await staff.get(`/api/suppliers/${id}`)).json().supplier.status).toBe('new');
    expect((await gm.get(`/api/suppliers/${id}`)).json().prices).toEqual([]);
  });

  it('资质：到期提醒、上传、查看、作废', async () => {
    const url = `/api/suppliers/${id}/qualifications`;
    expect((await staff.post(url, { type: 'license', name: '营业执照' })).statusCode).toBe(403);
    expect((await buyer.post(url, { type: 'cert', name: 'x', expiresOn: '2026-02-30' })).statusCode).toBe(400);
    const soon = (await buyer.post(url, { type: 'cert', name: '生产许可证', expiresOn: addDays(todayCN(), 30) })).json().id;
    await buyer.post(url, { type: 'cert', name: '还早的证', expiresOn: addDays(todayCN(), 31) });
    await buyer.post(url, { type: 'license', name: '营业执照' });
    // 前面的用例设过低库存线，"库存不多"的待办不在这里看
    const todos = (await buyer.get('/api/todos')).json().items.filter((t: { link: string }) => t.link !== '/stock?filter=low');
    expect(todos.map((t: { title: string }) => t.title)).toEqual(['资质还有 30 天到期：生产许可证']);
    expect((await staff.get('/api/todos')).json().items).toEqual([]);

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
    const up = `${url}/${soon}/files?name=${encodeURIComponent('许可证"1.png')}`;
    expect((await staff.upload(up, png)).statusCode).toBe(403);
    expect((await buyer.upload(up, Buffer.from('<html><script>alert(1)</script></html>'))).statusCode).toBe(400);
    const f = await buyer.upload(up, png);
    expect(f.statusCode).toBe(200);
    expect(files.size).toBe(1);
    const got = await staff.get(`/api/attachments/${f.json().id}`);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.rawPayload.equals(png)).toBe(true);
    expect((await new Client(ctx.app).get(`/api/attachments/${f.json().id}`)).statusCode).toBe(401);

    // 没开通 COS 时说清楚原因
    const c = new Client(noCos);
    await c.login(phones.buyer);
    const no = await c.upload(up, png);
    expect(no.statusCode).toBe(400);
    expect(no.json().error).toContain('COS');
    expect((await c.get(`/api/suppliers/${id}`)).json().filesEnabled).toBe(false);

    expect((await buyer.post(`${url}/${soon}/void`)).statusCode).toBe(200);
    expect((await buyer.post(`${url}/${soon}/void`)).statusCode).toBe(404);
    expect((await buyer.get('/api/todos')).json().items.filter((t: { link: string }) => t.link !== '/stock?filter=low')).toEqual([]);
  });

  it('新表也没有删除权限', async () => {
    for (const t of ['suppliers', 'materials', 'imported_prices', 'supplier_qualifications', 'attachments']) {
      await expect(sql`delete from ${sql.table(t)} where id = 0`.execute(ctx.db)).rejects.toThrow(/DELETE command denied/);
    }
  });
});
