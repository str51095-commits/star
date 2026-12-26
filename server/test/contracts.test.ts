import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chineseMoney, numberIn, parseContract, type Page } from '../src/contracts/parse.js';
import { imageSize, readContract } from '../src/contracts/read.js';
import { buildApp } from '../src/app.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';

/** 样本都是编的，不是真合同 */
const file = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

/** 一行一行写，用 | 隔开几列；列的位置固定 */
function page(...lines: string[]): Page {
  const xs = [60, 200, 340, 440, 540, 660, 780];
  return {
    width: 900,
    pieces: lines.flatMap((l, n) =>
      l
        .split('|')
        .map((t, i, all) => ({ text: t.trim(), cx: all.length === 1 ? 300 : xs[i]!, cy: 20 + n * 30, w: Math.min(110, t.trim().length * 12), h: 14 }))
        .filter((p) => p.text),
    ),
  };
}
const HEAD = '产品名称|规格型号|单位|数量|单价|金额（元）|备注';
const PARTIES = ['甲方：宁夏星昊光电建设工程有限公司', '乙方：某某测试五金店'];

describe('数字', () => {
  it('阿拉伯数字：去掉逗号和单位；不是数字的不要', () => {
    expect(['5,800.00 元', '￥58', 'Y1.5', '１２', '58。'].map((t) => numberIn(t))).toEqual(['5800', '58', '1.5', '12', '58']);
    expect(['', '约100', '3×95', '1.2.3', '-5', '1.23456789'].map((t) => numberIn(t))).toEqual(['', '', '', '', '', '']);
    expect(numberIn('1.2345', 3)).toBe('');
  });
  it('大写金额', () => {
    const cases: Array<[string, string]> = [
      ['伍仟捌佰元整', '5800'],
      ['壹拾壹万陆仟玖佰玖拾元整', '116990'],
      ['拾万元整', '100000'],
      ['壹佰贰拾万零叁佰圆整', '1200300'],
      ['叁仟零伍元贰角伍分', '3005.25'],
      ['壹佰元零伍分', '100.05'],
      ['壹亿贰仟万元整', '120000000'],
      ['随便写的', ''],
    ];
    for (const [t, n] of cases) expect([t, chineseMoney(t)]).toEqual([t, n]);
  });
});

describe('找供应商和物资', () => {
  it('普通的一份：都读出来，数字对得上', () => {
    const r = parseContract([page(...PARTIES, HEAD, '美格网|2*3|片|100|58|5800', '合计金额：|大写人民币：伍仟捌佰元整||||5800', '四，双方责任：运费由甲方负担。')]);
    expect(r).toMatchObject({ supplier: { name: '某某测试五金店' }, total: '5800', totalMatches: true, freight: '', freightNote: '双方责任：运费由甲方负担', expectedOn: null });
    expect(r.items).toEqual([{ name: '美格网', spec: '2*3', unit: '片', quantity: '100', unitPrice: '58', amount: '5800', matches: true }]);
  });
  it('金额对不上、合计对不上、大小写不一样，都标出来', () => {
    const wrong = parseContract([page(...PARTIES, HEAD, '电缆|3×95|m|100|58|6800', '合计|||||6800')]);
    expect(wrong.items[0]).toMatchObject({ unit: '米', matches: false });
    expect(wrong.totalMatches).toBe(true);
    expect(parseContract([page(...PARTIES, HEAD, '电缆|3×95|米|100|58|5800', '合计|||||9800')]).totalMatches).toBe(false);
    expect(parseContract([page(...PARTIES, HEAD, '电缆|3×95|米|100|58|5800', '合计|大写：伍仟玖佰元整||||5800')]).totalMatches).toBe(false);
  });
  it('没写的留空，不猜', () => {
    const r = parseContract([page(...PARTIES, HEAD, '电缆|||100||', '注：价格另议')]);
    expect(r.items).toEqual([{ name: '电缆', spec: '', unit: '', quantity: '100', unitPrice: '', amount: '', matches: null }]);
    expect(r).toMatchObject({ total: '', totalMatches: null });
    expect(parseContract([page('今天天气很好', '没有合同')])).toMatchObject({ supplier: { name: '', contact: '', phone: '' }, items: [], total: '' });
  });
  it('运费写成表格里一行的，不算物资，单独拿出来，合计里要加上', () => {
    const r = parseContract([page(...PARTIES, HEAD, '电缆|3×95|米|100|58|5800', '运费|||1|200|200', '合计|||||6000')]);
    expect(r.items).toHaveLength(1);
    expect(r).toMatchObject({ freight: '200', total: '6000', totalMatches: true });
  });
  it('表格跨页：下一页没有表头也接着读；表格结束后的数字不当成物资', () => {
    const r = parseContract([page(...PARTIES, HEAD, '电缆|3×95|米|100|58|5800'), page('桥架|200×100|米|10|30|300', '合计|||||6100', '附件|1|份|2|3|6')]);
    expect(r.items.map((i) => i.name)).toEqual(['电缆', '桥架']);
    expect(r.totalMatches).toBe(true);
  });
  it('我们自己写成乙方时，供应商是对方；两边都是自己时留空', () => {
    expect(parseContract([page('甲方：某某钢材有限公司', '乙方：宁夏星昊光电建设工程有限公司')]).supplier.name).toBe('某某钢材有限公司');
    expect(parseContract([page('乙方：宁夏星昊光电建设工程有限公司')]).supplier.name).toBe('');
  });
  it('到货日期过了的不填', () => {
    expect(parseContract([page('交货日期：2020年1月5日')]).expectedOn).toBeNull();
    expect(parseContract([page('交货日期：2099年2月30日')]).expectedOn).toBeNull();
    expect(parseContract([page('交货日期：2099年3月5日前')]).expectedOn).toBe('2099-03-05');
  });
});

describe('读文件', () => {
  const cable = { name: '铝合金电力电缆', unit: '米', quantity: '1200', unitPrice: '86.5', amount: '103800', matches: true };
  it('电子版 PDF：表头折行、规格折行都能接上', async () => {
    const r = await readContract(file('contract-text.pdf'));
    expect(r).toMatchObject({ source: 'text', supplier: { name: '宁夏测试电缆制造有限公司', contact: '王小明', phone: '0951-6012345' }, total: '116990', totalMatches: true, expectedOn: '2027-03-15' });
    expect(r.items).toHaveLength(3);
    expect(r.items[0]).toEqual({ ...cable, spec: 'ZC-YJLHV22-0.6/1kV 3×185+1×95' });
    // 合同里的银行账号一律不往外拿
    expect(JSON.stringify(r)).not.toContain('6222000011112222');
  });
  it('照片：从图片里认字', async () => {
    const r = await readContract(file('contract-photo.jpg'));
    expect(r).toMatchObject({ source: 'ocr', supplier: { name: '宁夏测试电缆制造有限公司' }, total: '116990', totalMatches: true });
    expect(r.items.map((i) => i.quantity)).toEqual(['1200', '5000', '300']);
    expect(r.items[0]).toMatchObject(cable);
    expect(JSON.stringify(r)).not.toContain('6222000011112222');
  }, 60_000);
  it('Word：表格、合并的格子、落款里的联系人', async () => {
    const r = await readContract(file('contract-word.docx'));
    expect(r).toMatchObject({ source: 'text', supplier: { name: '宁夏某某逆变器有限公司', contact: '赵六', phone: '13900002222' }, freight: '600', total: '75640', totalMatches: true });
    expect(r.items.map((i) => [i.name, i.spec, i.quantity])).toEqual([
      ['组串式逆变器', 'SG110CX', '4'],
      ['通讯棒', 'WiNet-S', '4'],
    ]);
  });
  it('读不了的文件，说清楚为什么', async () => {
    const pad = Buffer.alloc(200, 0x20);
    const bad: Array<[Buffer, string]> = [
      [Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), pad]), '另存为 .docx'],
      [Buffer.concat([Buffer.from('随便写的文字'), pad]), '只能读'],
      [Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), pad]), '打不开'],
      [Buffer.concat([Buffer.from('%PDF-1.7'), pad]), '打不开'],
    ];
    for (const [b, msg] of bad) await expect(readContract(b)).rejects.toThrow(msg);
    const big = Buffer.alloc(60);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big);
    big.writeUInt32BE(50_000, 16);
    big.writeUInt32BE(50_000, 20);
    expect(imageSize(big)).toEqual({ w: 50_000, h: 50_000 });
    await expect(readContract(big)).rejects.toThrow('图片太大');
  });
});

describe('不往外传', () => {
  it('识字组件里没有联网统计的功能（1.31 版开始有，所以锁定在 1.24.3，升级前要先看这一条）', () => {
    const dir = new URL('../node_modules/onnxruntime-node/bin/', import.meta.url);
    const libs = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /linux.*libonnxruntime\.so/.test(f));
    expect(libs.length).toBeGreaterThan(0);
    for (const f of libs) expect(readFileSync(new URL(f, dir)).includes('events.data.microsoft.com')).toBe(false);
  });
});

describe('接口', () => {
  let ctx: Ctx;
  let staff: Client;
  beforeAll(async () => {
    ctx = await setup();
    await ctx.app.close();
    ctx.app = await buildApp({ config: ctx.config, db: ctx.db, storage: null, readContract });
    await createUser(ctx.db, { name: '李四', phone: '13800000005' });
    staff = new Client(ctx.app);
    await staff.login('13800000005');
  });
  afterAll(() => ctx.close());

  it('要先登录；配上已有的供应商和物资；只读，不存任何东西', async () => {
    const word = file('contract-word.docx');
    expect((await new Client(ctx.app).upload('/api/contracts/read', word)).statusCode).toBe(401);
    const none = (await staff.upload('/api/contracts/read', word)).json();
    expect(none.supplier).toMatchObject({ name: '宁夏某某逆变器有限公司', match: null });
    expect(none.items.map((i: any) => i.match)).toEqual([null, null]);
    const s = (await staff.post('/api/suppliers', { name: '宁夏某某逆变器有限公司', contact: '赵六', phone: '13900002222' })).json().id;
    const m = (await staff.post('/api/materials', { name: '组串式逆变器', spec: 'sg110cx', priceUnit: '台' })).json().id;
    await staff.post('/api/materials', { name: '通讯棒', spec: '别的型号', priceUnit: '个' });
    const count = async () => Number((await ctx.db.selectFrom('operation_logs').select(({ fn }) => fn.countAll().as('n')).executeTakeFirstOrThrow()).n);
    const before = await count();
    const r = (await staff.upload('/api/contracts/read', word)).json();
    expect(r.supplier.match).toEqual({ id: s, name: '宁夏某某逆变器有限公司', status: 'new' });
    expect(r.items[0].match).toMatchObject({ id: m, priceUnit: '台', stockUnit: '台', unitsPerStock: '1' });
    // 规格不一样的不算同一种
    expect(r.items[1].match).toBeNull();
    expect(await count()).toBe(before);
    expect(await ctx.db.selectFrom('attachments').selectAll().execute()).toEqual([]);
    expect(await ctx.db.selectFrom('purchase_orders').selectAll().execute()).toEqual([]);
  });
  it('读不了的，返回一句能看懂的话', async () => {
    const r = await staff.upload('/api/contracts/read', Buffer.alloc(300, 0x41));
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('只能读');
    expect((await staff.upload('/api/contracts/read', Buffer.from('短'))).statusCode).toBe(400);
  });
});
