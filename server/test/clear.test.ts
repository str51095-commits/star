import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { clearTestData } from '../src/cli/clear-test-data.js';
import type { FileStorage } from '../src/files/storage.js';
import { addDays, todayCN } from '../src/lib/dates.js';
import { Client, createUser, MYSQL, setup, type Ctx } from './helpers.js';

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
const today = todayCN();
let ctx: Ctx;
let gm: Client, finance: Client, keeper: Client, staff: Client;
let project = 0, supplier = 0, material = 0, quali = 0, seq = 0;
const ok = async (r: Promise<{ statusCode: number; json: () => any; body: string }>) => {
  const x = await r;
  expect(x.statusCode, x.body).toBe(200);
  return x.json();
};
const count = async (t: string) => Number((await sql<{ n: number }>`select count(*) as n from ${sql.table(t)}`.execute(ctx.db)).rows[0]!.n);
async function submit(quantity: string) {
  const content = { projectId: project, supplierId: supplier, items: [{ materialId: material, unitPrice: '3', quantity, unitKey: '' }], freight: '0', discount: '0', expectedOn: addDays(today, 5), deliveryType: 'warehouse', address: '', receiver: '张三', remark: '', urgent: false, urgentReason: '' };
  const { id } = await ok(staff.post('/api/orders', { clientKey: `clear-order-${++seq}`, content }));
  return { id: id as number, ...(await ok(staff.post(`/api/orders/${id}/submit`, { rev: 1, content, confirmDuplicate: true }))) };
}
const run = async (yes: boolean) => {
  const lines: string[] = [];
  await clearTestData({ ...MYSQL, run: yes, log: (m) => lines.push(m) });
  return lines.join('\n');
};

beforeAll(async () => {
  ctx = await setup({ dataEncryptionKey: randomBytes(32).toString('base64') }, storage);
  const cs: Client[] = [];
  for (const [name, phone, roles] of [['马总', '13800000003', ['gm']], ['财务', '13800000004', ['finance']], ['仓管', '13800000007', ['warehouse']], ['李四', '13800000005', ['pm']]] as const) {
    await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [gm, finance, keeper, staff] = cs as [Client, Client, Client, Client];
  project = (await ok(gm.post('/api/projects', { name: 'A 厂房' }))).id;
  await ok(gm.post(`/api/projects/${project}/manager`, { userId: (await ok(gm.get(`/api/projects/${project}`))).managers[0].id }));
  supplier = (await ok(staff.post('/api/suppliers', { name: '宁夏某某电缆有限公司', contact: '王', phone: '13911112222' }))).id;
  material = (await ok(staff.post('/api/materials', { name: '电缆', spec: '', category: '电缆', priceUnit: '米' }))).id;
  quali = (await ok(gm.post(`/api/suppliers/${supplier}/qualifications`, { type: 'license', name: '营业执照', expiresOn: null }))).id;
  await ok(gm.upload(`/api/suppliers/${supplier}/qualifications/${quali}/files?name=a.pdf`, PDF));

  // 导入一条历史价格
  const { insertId } = await ctx.db.insertInto('import_batches').values({ type: 'prices', file_name: 'x.xlsx', total_rows: 1, success_rows: 1, skipped_rows: 0, failed_rows: 0, imported_by: 1 }).executeTakeFirstOrThrow();
  await ctx.db.insertInto('imported_prices').values({ batch_id: Number(insertId), material_id: material, supplier_id: supplier, purchased_on: '2026-01-01', unit_price: '2.5', quantity: null, project_name: 'A 厂房' }).execute();
  // 总经理收微信推送
  await ctx.db.updateTable('users').set({ push_mode: 'owner' }).where('phone', '=', '13800000003').execute();
  // 每一种单据都录一点
  await ok(staff.post(`/api/projects/${project}/list`, { clientKey: 'clear-list-1', baseVersion: 0, items: [{ materialId: material, group: '', name: '电缆', spec: '', unit: '米', quantity: '100' }] }));
  await ok(staff.upload(`/api/projects/${project}/list/file?name=a.pdf`, PDF));
  const o = await submit('100');
  await ok(staff.upload(`/api/orders/${o.id}/files?name=a.pdf`, PDF));
  await ok(gm.post(`/api/orders/${o.id}/approve`, { version: 1 }));
  await ok(finance.post(`/api/orders/${o.id}/pay`, { version: 1, holder: '宁夏某某电缆有限公司', bank: '工商银行', account: '6222021234567890123', paidOn: today }));
  await ok(finance.upload(`/api/orders/${o.id}/payment/files?name=a.pdf`, PDF));
  const receive = async (accepted: string) => {
    const d = await ok(keeper.get(`/api/orders/${o.id}`));
    const photo = (await ok(keeper.upload(`/api/orders/${o.id}/photos?name=a.jpg`, JPG))).id;
    await ok(keeper.post(`/api/orders/${o.id}/deliveries`, { clientKey: `clear-delivery-${++seq}`, deliveredOn: today, deliveryType: 'warehouse', remark: '', photoIds: [photo], items: [{ itemId: d.receiving.items[0].id, received: '50', accepted, reason: accepted === '50' ? '' : '坏的' }] }));
  };
  await receive('50');
  await receive('40');
  // 作废一批：有冲销单指向原来那张
  const d = await ok(keeper.get(`/api/orders/${o.id}`));
  await ok(keeper.post(`/api/orders/${o.id}/deliveries/${d.receiving.deliveries[0].id}/void`, { reason: '数错了' }));
  // 传了照片没提交的
  await ok(keeper.upload(`/api/orders/${o.id}/photos?name=b.jpg`, JPG));
  const q = (await ok(staff.post('/api/stock/requests', { clientKey: 'clear-req-1', type: 'issue', projectId: project, items: [{ materialId: material, quantity: '5' }], remark: '' }))).id;
  await ok(keeper.post(`/api/stock/requests/${q}/confirm`));
  const t = (await ok(keeper.post('/api/stock/takes'))).id;
  await ok(keeper.put(`/api/stock/takes/${t}/items`, { items: [{ materialId: material, actual: '33' }] }));
  await ok(keeper.post(`/api/stock/takes/${t}/submit`));
  await ok(gm.post(`/api/stock/takes/${t}/approve`, { version: 1 }));
  const e = (await ok(staff.post('/api/expenses', { clientKey: 'clear-expense-1', type: 'advance', projectId: project, reason: '开工', occurredOn: null, amount: '300' }))).id;
  await ok(gm.post(`/api/expenses/${e}/approve`, { version: 1 }));
  await ok(finance.post(`/api/expenses/${e}/pay`, { version: 2, paidOn: today }));
  await ok(staff.upload(`/api/expenses/${e}/files?name=a.pdf`, PDF));
});
afterAll(() => ctx.close());

const GONE = ['purchase_orders', 'purchase_order_items', 'order_approvals', 'payments', 'supplier_bank_accounts', 'deliveries', 'delivery_items', 'order_exceptions', 'stock', 'stock_docs', 'stock_doc_items', 'stock_ledger', 'stock_requests', 'stock_request_items', 'stocktakes', 'stocktake_items', 'expenses', 'expense_payments', 'project_lists', 'project_list_items', 'notify_messages', 'notify_attempts'];
const STAY = ['users', 'user_roles', 'suppliers', 'supplier_qualifications', 'materials', 'imported_prices', 'warehouses', 'sessions', 'doc_sequences'];

describe('正式使用前清空测试数据', () => {
  it('不加 --yes 只看，不改动', async () => {
    const m = await ctx.db.selectFrom('notify_messages').select('id').executeTakeFirstOrThrow();
    await ctx.db.insertInto('notify_attempts').values({ message_id: m.id, attempt_no: 1, callback_key: 'clear-callback-key', sent_at: new Date() }).execute();
    for (const t of GONE) expect(await count(t), t).toBeGreaterThan(0);
    const text = await run(false);
    expect(text).toContain('采购单（含草稿）：1');
    expect(text).toContain('员工账号：4');
    expect(text).toContain('项目：1');
    expect(text).toContain('导入的历史价格：1');
    expect(text).toMatch(/CG\d{8}-01 {2}李四 {2}电缆 100 米/);
    expect(text).toContain('什么都没有改');
    for (const t of GONE) expect(await count(t), t).toBeGreaterThan(0);
  });

  it('多出不认识的表时不做', async () => {
    const mysql = await import('mysql2/promise');
    const c = await mysql.createConnection({ host: MYSQL.host, port: MYSQL.port, user: 'root', password: MYSQL.rootPassword, database: MYSQL.database, ssl: { rejectUnauthorized: false } });
    await c.query('CREATE TABLE new_things (id INT PRIMARY KEY)');
    await expect(run(true)).rejects.toThrow('new_things');
    await c.query('DROP TABLE new_things');
    await c.end();
    expect(await count('purchase_orders')).toBe(1);
  });

  it('单据、库存、项目清空，员工、供应商、物资、历史价格和它们的附件、记录都还在', async () => {
    const before = await Promise.all(STAY.map(count));
    expect(await run(true)).toContain('✓ 测试数据已清空');
    for (const t of GONE) expect(await count(t), t).toBe(0);
    expect(await Promise.all(STAY.map(count))).toEqual(before);
    expect(await ctx.db.selectFrom('imported_prices').select(['unit_price', 'project_name']).where('voided_at', 'is', null).execute()).toMatchObject([{ project_name: 'A 厂房' }]);
    expect((await ctx.db.selectFrom('users').select('push_mode').where('phone', '=', '13800000003').executeTakeFirstOrThrow()).push_mode).toBe('owner');
    expect((await ctx.db.selectFrom('attachments').select(['owner_type', 'owner_id']).execute())).toEqual([{ owner_type: 'supplier_qualification', owner_id: quali }]);
    const logs = await ctx.db.selectFrom('operation_logs').select(['target_type', 'action']).execute();
    expect(new Set(logs.map((l) => l.target_type))).toEqual(new Set(['user', 'supplier', 'material', 'project', 'system'].filter((t) => logs.some((l) => l.target_type === t))));
    expect(logs.filter((l) => l.target_type === 'project')).toEqual([]);
    expect((await ctx.db.selectFrom('projects').select(['is_stock']).execute())).toEqual([{ is_stock: 1 }]);
    expect(logs.filter((l) => l.target_type === 'system')).toHaveLength(1);
  });

  it('清空以后接着能用：不用重新登录，单号接着编，页面都是空的', async () => {
    expect((await ok(gm.get('/api/stats'))).total).toMatchObject({ orders: 0, approved: '0.00', expenses: '0.00' });
    expect((await ok(gm.get('/api/projects?all=1'))).items).toHaveLength(1);
    // 原来的项目名空出来了，可以重新建
    project = (await ok(gm.post('/api/projects', { name: 'A 厂房' }))).id;
    expect((await ok(gm.get('/api/todos'))).items.filter((x: any) => /order|expense|stock/.test(x.key))).toEqual([]);
    expect((await submit('10')).orderNo).toMatch(/-02$/);
  });

  it('只能做一次', async () => {
    await expect(run(true)).rejects.toThrow('已经清空过一次');
    await expect(run(false)).rejects.toThrow('不能再用');
    expect(await count('purchase_orders')).toBe(1);
  });
});
