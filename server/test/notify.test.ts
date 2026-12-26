import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, todayCN } from '../src/lib/dates.js';
import { pushplusChannel, type PushChannel, type PushMessage, type SendResult } from '../src/notify/channel.js';
import { dispatchOne, quietNow } from '../src/notify/dispatcher.js';
import { enqueue, enqueueReminders, mask, orderTitle } from '../src/notify/messages.js';
import { Client, createUser, setup, type Ctx } from './helpers.js';
import http from 'node:http';

let ctx: Ctx;
let admin: Client, buyer: Client, gm: Client, finance: Client, staff: Client;
const uid: Record<string, number> = {};
let project = 0, supplier = 0, cable = 0, seq = 0;

/** 明天（一定比现在晚，刚放进队列的消息都到时间了）北京时间几点 */
const at = (h: number, m = 0, day = 0) => new Date(Date.parse(addDays(todayCN(), day + 1) + 'T00:00:00Z') + (h - 8) * 3600_000 + m * 60_000);
let clock = at(10);
const sent: PushMessage[] = [];
let reply: (m: PushMessage) => SendResult = () => ({ accepted: true, code: '200', shortCode: `s${sent.length}`, error: null });
const channel: PushChannel = {
  async send(m) {
    sent.push(m);
    return reply(m);
  },
};
const okReply = reply;
const run = (c: PushChannel | null = channel) => dispatchOne(ctx.db, { channel: c, publicUrl: 'https://1.2.3.4', now: () => clock });
/** 发到没有可发的为止；每发一条把时间往后拨 15 秒，不碰每分钟的限制 */
async function drain() {
  while (await run()) clock = new Date(clock.getTime() + 15_000);
}
const keyOf = (m: PushMessage) => m.callbackUrl.split('/').pop()!;
const callback = (key: string, sendStatus: number, message = '', type = 'application/json') =>
  ctx.app.inject({ method: 'POST', url: `/api/notify/callback/${key}`, headers: { 'content-type': type }, payload: JSON.stringify({ event: 'message_complate', messageInfo: { message, shortCode: 'x', sendStatus } }) });
const all = () => ctx.db.selectFrom('notify_messages').selectAll().orderBy('id').execute();
const last = async () => (await all()).at(-1)!;
/** 测试之间互不影响：没发的都作废，发送时间都挪到以前 */
async function clear() {
  await ctx.db.updateTable('notify_messages').set({ status: 'skipped' }).where('status', 'in', ['queued', 'sending', 'sent']).execute();
  await ctx.db.updateTable('notify_attempts').set({ sent_at: at(0, 0, -5) }).execute();
  await ctx.db.updateTable('system_alerts').set({ resolved_at: new Date() }).where('resolved_at', 'is', null).execute();
  await ctx.db.updateTable('settings').set({ v: '1970-01-01T00:00:00Z' }).where('k', '=', 'push_paused_until').execute();
  sent.length = 0;
  reply = okReply;
  clock = at(10);
}
const alerts = async () => (await ctx.db.selectFrom('system_alerts').select('dedupe_key').where('resolved_at', 'is', null).execute()).map((a) => a.dedupe_key);

beforeAll(async () => {
  ctx = await setup();
  const people: Array<[string, string, string[]]> = [
    ['管理员', '13800000001', ['admin']],
    ['采购', '13800000002', ['buyer']],
    ['马总', '13800000003', ['gm']],
    ['财务', '13800000004', ['finance']],
    ['李四', '13800000005', []],
  ];
  const cs: Client[] = [];
  for (const [name, phone, roles] of people) {
    uid[name] = await createUser(ctx.db, { name, phone, roles: roles as any });
    const c = new Client(ctx.app);
    await c.login(phone);
    cs.push(c);
  }
  [admin, buyer, gm, finance, staff] = cs as any;
  project = (await buyer.post('/api/projects', { name: 'A 厂房<b>' })).json().id;
  supplier = (await staff.post('/api/suppliers', { name: '机密供应商公司', contact: '王经理', phone: '13911112222' })).json().id;
  cable = (await staff.post('/api/materials', { name: '电力电缆', spec: '3×95', category: '电缆', priceUnit: '米' })).json().id;
});
afterAll(() => ctx.close());

const content = (over: Record<string, unknown> = {}) => ({
  projectId: project,
  supplierId: supplier,
  items: [{ materialId: cable, unitPrice: '58.2', quantity: '1000', unitKey: '' }],
  freight: '0',
  expectedOn: addDays(todayCN(), 10),
  deliveryType: 'warehouse',
  address: '',
  receiver: '张三 13822223333',
  remark: '',
  urgent: false,
  urgentReason: '',
  ...over,
});
async function submit(over = {}) {
  const c = content(over);
  const d = (await staff.post('/api/orders', { clientKey: `notify-key-${++seq}`, content: c })).json();
  const no = (await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).json().orderNo as string;
  return { id: d.id as number, no };
}
const setPush = (name: string, mode: string, token?: string) => admin.put(`/api/admin/users/${uid[name]}/push`, { mode, token });

describe('标题和正文', () => {
  const o = { order_no: 'CG20261215-03', summary: '电缆 500 米', project: 'XX 项目', total: 5820000, urgent: 0, reject_reason: null };
  it('和约定的格式一样，最多 100 字，单号一定在', () => {
    expect(orderTitle('pending', o)).toBe('待审批｜电缆 500 米｜XX 项目｜58200 元｜单号 CG20261215-03');
    expect(orderTitle('pending', { ...o, urgent: 1, total: 5820050 })).toBe('加急｜待审批｜电缆 500 米｜XX 项目｜58200.50 元｜单号 CG20261215-03');
    expect(orderTitle('remind', o)).toMatch(/^催办｜待审批｜/);
    const long = orderTitle('remind', { ...o, urgent: 1, summary: '长'.repeat(200), project: '项'.repeat(100), total: 999999999999 });
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).toContain('单号 CG20261215-03');
    const rej = orderTitle('rejected', { ...o, reject_reason: '贵'.repeat(200) });
    expect(rej.length).toBe(100);
    expect(rej).toMatch(/^已驳回｜单号 CG20261215-03｜原因：贵/);
  });
  it('手写内容里的手机号、银行账号遮住，规格不受影响', () => {
    expect(mask('打给 139 1111 2222 或 6222-0212-3456-7890')).toBe('打给 *** 或 ***');
    expect(mask('YJV22-3×95 C100×50×20×2.5 500 米')).toBe('YJV22-3×95 C100×50×20×2.5 500 米');
  });
});

describe('设置推送', () => {
  it('只有总经理和管理员能设；不能两个人用同一个；令牌不全部显示', async () => {
    for (const c of [buyer, finance, staff]) {
      expect((await c.put(`/api/admin/users/${uid['马总']}/push`, { mode: 'owner' })).statusCode).toBe(403);
      expect((await c.get('/api/admin/push')).statusCode).toBe(403);
      expect((await c.get('/api/admin/push/messages')).statusCode).toBe(403);
    }
    // 这个接口每分钟限 5 次，只试一次
    expect((await staff.post(`/api/admin/users/${uid['马总']}/push-test`)).statusCode).toBe(403);
    expect((await gm.get('/api/admin/push')).statusCode).toBe(200);
    expect((await admin.get('/api/admin/push')).json().missing.map((m: any) => m.name)).toEqual(['马总', '财务']);
    expect((await admin.post(`/api/admin/users/${uid['马总']}/push-test`)).statusCode).toBe(400);
    expect((await setPush('马总', 'friend')).statusCode).toBe(400);
    expect((await setPush('马总', 'friend', 'aaaa1111,bbbb2222')).statusCode).toBe(400);
    expect((await setPush('马总', 'friend', 'gmtoken00001')).statusCode).toBe(200);
    expect((await setPush('财务', 'friend', 'gmtoken00001')).json().error).toContain('马总');
    expect((await setPush('财务', 'friend', 'fintoken0002')).statusCode).toBe(200);
    expect((await setPush('管理员', 'owner')).statusCode).toBe(200);
    expect((await setPush('李四', 'owner')).json().error).toContain('只能有一个人');
    const u = (await admin.get(`/api/admin/users/${uid['马总']}`)).body;
    expect(u).toContain('"pushTokenTail":"0001"');
    expect(u).not.toContain('gmtoken00001');
    expect((await admin.get('/api/admin/push')).json().missing).toEqual([]);
  });
  it('测试消息：夜里也马上发，失败不重试', async () => {
    clock = at(23);
    const r = await admin.post(`/api/admin/users/${uid['管理员']}/push-test`);
    expect(await run()).toBe(true);
    expect(sent[0]!.to).toBeNull();
    expect(sent[0]!.content).toContain('https://1.2.3.4/');
    const id = r.json().messageId;
    expect((await admin.get(`/api/admin/push/messages/${id}`)).json()).toMatchObject({ status: 'sent', user: '管理员' });
    await callback(keyOf(sent[0]!), 2);
    expect((await admin.get(`/api/admin/push/messages/${id}`)).json().statusLabel).toBe('已送达');
    reply = () => ({ accepted: false, code: '903', shortCode: null, error: '消息令牌不对', misconfigured: true });
    await admin.post(`/api/admin/users/${uid['马总']}/push-test`);
    await run();
    expect(await last()).toMatchObject({ status: 'failed', error: '消息令牌不对', attempts: 1 });
    expect(await alerts()).toEqual(['push_account']);
    await clear();
  });
});

describe('单据的消息', () => {
  it('提交 → 总经理；批准 → 财务和提交人；没设推送的不发；正文不含敏感内容', async () => {
    const o = await submit();
    await drain();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'gmtoken00001', title: `待审批｜电力电缆 1000 米｜A 厂房<b>｜58200 元｜单号 ${o.no}` });
    const html = sent[0]!.content;
    expect(html).toContain('提交人：李四');
    expect(html).toContain(`<a href="https://1.2.3.4/o/${o.no}">去审批</a>`);
    for (const secret of ['机密供应商', '王经理', '13911112222', '13822223333', '{{BASE}}']) expect(sent[0]!.title + html).not.toContain(secret);
    await gm.post(`/api/orders/${o.id}/approve`, { version: 1 });
    await drain();
    expect(sent.slice(1).map((m) => [m.to, m.title.split('｜')[0]])).toEqual([['fintoken0002', '待付款']]);
    await setPush('李四', 'friend', 'stafftoken03');
    const p = await submit();
    await gm.post(`/api/orders/${p.id}/reject`, { version: 1, reason: '太贵<script>，打 13911112222 再问' });
    await drain();
    // 待审批那条还没发就已经驳回了，不用再发
    expect(sent.slice(2).map((m) => m.title)).toEqual([`已驳回｜单号 ${p.no}｜原因：太贵<script>，打 *** 再问`]);
    expect(sent.at(-1)!.content).toContain('太贵&#60;script&#62;');
    expect((await all()).filter((m) => m.order_id === p.id).map((m) => m.status)).toEqual(['skipped', 'sent']);
    await clear();
  });
  it('交给采购员 → 采购员；采购员提交后被驳回，两个人都通知；财务有待办', async () => {
    await setPush('采购', 'friend', 'buyertoken04');
    const c = content();
    const d = (await staff.post('/api/orders', { clientKey: `notify-key-${++seq}`, content: c })).json();
    await staff.post(`/api/orders/${d.id}/handoff`, { rev: 1, content: c });
    await drain();
    expect(sent.map((m) => [m.to, m.title.split('｜')[0]])).toEqual([['buyertoken04', '待补充']]);
    const b = (await buyer.get(`/api/orders/${d.id}`)).json();
    await buyer.post(`/api/orders/${d.id}/submit`, { rev: b.order.rev, content: c, confirmDuplicate: true });
    await gm.post(`/api/orders/${d.id}/reject`, { version: 1, reason: '再问' });
    await drain();
    expect(sent.slice(1).map((m) => m.to).sort()).toEqual(['buyertoken04', 'stafftoken03']);
    expect((await finance.get('/api/todos')).json().items[0]).toMatchObject({ title: '1 张单待付款' });
    await clear();
  });
  it('总经理自己提交的单，发给管理员审批', async () => {
    const c = content();
    const d = (await gm.post('/api/orders', { clientKey: `notify-key-${++seq}`, content: c })).json();
    expect((await gm.post(`/api/orders/${d.id}/submit`, { rev: 1, content: c, confirmDuplicate: true })).statusCode).toBe(200);
    await drain();
    // 管理员是推送账号本人，不带好友令牌
    expect(sent.map((m) => [m.to, m.title.split('｜')[0]])).toEqual([[null, '待审批']]);
    expect((await admin.post(`/api/orders/${d.id}/reject`, { version: 1, reason: '测试' })).statusCode).toBe(200);
    await clear();
  });
  it('没提交成功的不发', async () => {
    const n = (await all()).length;
    const d = (await staff.post('/api/orders', { clientKey: `notify-key-${++seq}`, content: content() })).json();
    expect((await staff.post(`/api/orders/${d.id}/submit`, { rev: 1, content: content({ receiver: '' }) })).statusCode).toBe(400);
    expect((await all()).length).toBe(n);
  });
  it('催办：普通单 24 小时、加急单 2 小时，各只一次；处理过的不催', async () => {
    const a = await submit();
    const b = await submit({ urgent: true, urgentReason: '开工' });
    await drain();
    const base = new Date();
    const titles = () => sent.map((m) => m.title).filter((t) => t.includes('催办'));
    await enqueueReminders(ctx.db, new Date(base.getTime() + 1.9 * 3600_000));
    await drain();
    expect(titles()).toEqual([]);
    for (const h of [2.1, 2.2, 23.9]) await enqueueReminders(ctx.db, new Date(base.getTime() + h * 3600_000));
    await drain();
    expect(titles()).toEqual([expect.stringMatching(new RegExp(`^加急｜催办｜待审批｜.*${b.no}$`))]);
    await gm.post(`/api/orders/${b.id}/approve`, { version: 1 });
    for (const h of [24.1, 48]) await enqueueReminders(ctx.db, new Date(base.getTime() + h * 3600_000));
    await drain();
    expect(titles()).toHaveLength(2);
    expect(titles()[1]).toContain(a.no);
    await gm.post(`/api/orders/${a.id}/approve`, { version: 1 });
    await clear();
  });
});

describe('发送规则', () => {
  const put = (n: number, title = '消息', urgent = false, mine = uid['管理员']!) => enqueue(ctx.db, { event: 'approved', userId: mine, title: `${title}${n}`, content: `<p>${n}</p>`, urgent });
  const ready = () => ctx.db.updateTable('notify_messages').set({ next_at: at(0, 0, -1) }).where('status', '=', 'queued').execute();
  it('每分钟最多 5 条，加急的先发', async () => {
    for (let i = 0; i < 7; i++) await put(i);
    await put(9, '急', true);
    await ready();
    let n = 0;
    while (await run()) n++;
    expect(n).toBe(5);
    expect(sent[0]!.title).toBe('急9');
    clock = new Date(clock.getTime() + 62_000);
    while (await run()) n++;
    expect(n).toBe(8);
    await clear();
  });
  it('夜里 22 点到 7 点只发加急的', async () => {
    expect([21, 22, 23, 0, 6, 7].map((h) => quietNow(at(h)))).toEqual([false, true, true, true, true, false]);
    await put(1);
    await put(2, '急', true);
    await ready();
    clock = at(22, 30);
    await drain();
    expect(sent.map((m) => m.title)).toEqual(['急2']);
    clock = at(6, 59, 1);
    expect(await run()).toBe(false);
    clock = at(7, 0, 1);
    await drain();
    expect(sent).toHaveLength(2);
    await clear();
  });
  it('同样内容 1 小时最多 3 条', async () => {
    for (let i = 0; i < 4; i++) await put(1, '一样');
    await ready();
    await drain();
    expect(sent).toHaveLength(3);
    clock = new Date(clock.getTime() + 3600_000);
    await drain();
    expect(sent).toHaveLength(4);
    await clear();
  });
  it('每天的上限：到 80% 提醒管理员，用完当天不再发，第二天接着发', async () => {
    await ctx.db.updateTable('settings').set({ v: '10' }).where('k', '=', 'push_daily_limit').execute();
    for (let i = 0; i < 12; i++) await put(i);
    await ready();
    clock = at(9);
    for (let i = 0; i < 7; i++) {
      await run();
      clock = new Date(clock.getTime() + 15_000);
    }
    expect(await alerts()).toEqual([]);
    await drain();
    expect(sent).toHaveLength(10);
    expect(await alerts()).toEqual([`push_quota_${todayCN(clock)}`]);
    clock = at(9, 0, 1);
    await drain();
    expect(sent).toHaveLength(12);
    await ctx.db.updateTable('settings').set({ v: '150' }).where('k', '=', 'push_daily_limit').execute();
    await clear();
  });
  it('失败隔 10 分钟重试，最多 2 次，还不行提醒管理员', async () => {
    reply = () => ({ accepted: false, code: '500', shortCode: null, error: '系统异常' });
    await put(1);
    await ready();
    await run();
    expect(await last()).toMatchObject({ status: 'queued', attempts: 1 });
    clock = new Date(clock.getTime() + 9 * 60_000);
    expect(await run()).toBe(false);
    clock = new Date(clock.getTime() + 2 * 60_000);
    // 第二次对方收下了，但回调说没送到
    reply = okReply;
    await run();
    expect((await callback(keyOf(sent[1]!), 3, '用户未关注')).statusCode).toBe(200);
    expect(await last()).toMatchObject({ status: 'queued', attempts: 2, error: 'PushPlus 发送失败：用户未关注' });
    expect(await alerts()).toEqual([]);
    clock = new Date(clock.getTime() + 11 * 60_000);
    reply = () => ({ accepted: false, code: '500', shortCode: null, error: '系统异常' });
    await run();
    expect(await last()).toMatchObject({ status: 'failed', attempts: 3 });
    expect(await alerts()).toEqual(['push_failed']);
    expect(sent).toHaveLength(3);
    await clear();
  });
  it('回调：猜的随机码没用；先失败后成功以成功为准；重复通知不影响；标错类型也认', async () => {
    expect((await callback('a'.repeat(32), 2)).statusCode).toBe(404);
    await put(1);
    await ready();
    await run();
    const k = keyOf(sent[0]!);
    expect((await callback(k, 1)).statusCode).toBe(200);
    expect((await last()).status).toBe('sent');
    expect((await ctx.app.inject({ method: 'POST', url: `/api/notify/callback/${k}`, headers: { 'content-type': 'text/plain' }, payload: '乱写' })).statusCode).toBe(200);
    expect((await last()).status).toBe('sent');
    await callback(k, 2, '', 'text/plain');
    expect((await last()).status).toBe('delivered');
    await callback(k, 3);
    expect((await last()).status).toBe('delivered');
    await clear();
  });
  it('30 分钟没回调标"未确认"，提醒管理员，不重发；后来又到了就改成已送达', async () => {
    await put(1);
    await ready();
    await run();
    clock = new Date(clock.getTime() + 31 * 60_000);
    await drain();
    expect(await last()).toMatchObject({ status: 'unconfirmed' });
    expect(sent).toHaveLength(1);
    expect(await alerts()).toEqual(['push_unconfirmed']);
    await callback(keyOf(sent[0]!), 2);
    expect((await last()).status).toBe('delivered');
    await clear();
  });
  it('账号被限制：停 1 小时，不占重试次数', async () => {
    reply = () => ({ accepted: false, code: '900', shortCode: null, error: '限制', blocked: true });
    await put(1);
    await put(2);
    await ready();
    await drain();
    expect(sent).toHaveLength(1);
    expect((await all()).slice(-2).map((m) => [m.status, m.attempts])).toEqual([['queued', 0], ['queued', 0]]);
    expect((await admin.get('/api/admin/push')).json()).toHaveProperty('pausedUntil');
    reply = okReply;
    clock = new Date(clock.getTime() + 61 * 60_000);
    await drain();
    expect(sent).toHaveLength(3);
    expect(await alerts()).toEqual([]);
    await clear();
  });
  it('停用的人、换岗的人不发；没设置令牌时不攒着', async () => {
    await submit();
    await ctx.db.updateTable('user_roles').set({ revoked_at: new Date() }).where('user_id', '=', uid['马总']!).execute();
    await drain();
    expect(sent).toEqual([]);
    expect(await last()).toMatchObject({ status: 'skipped', error: '这位员工已经不是这个角色了' });
    await put(1);
    expect(await run(null)).toBe(false);
    expect(await last()).toMatchObject({ status: 'skipped', error: '微信推送还没有设置' });
    const page = (await admin.get('/api/admin/push/messages?status=skipped&limit=2')).json();
    expect(page.items).toHaveLength(2);
    expect(page.total).toBeGreaterThan(2);
    await clear();
  });
});

describe('PushPlus 接口', () => {
  it('参数、返回码、断网', async () => {
    const got: any[] = [];
    let answer: [number, string] = [200, '{"code":200,"msg":"请求成功","data":"abc123"}'];
    const srv = http.createServer((q, r) => {
      let b = '';
      q.on('data', (x) => (b += x));
      q.on('end', () => {
        got.push([q.method, q.headers['content-type'], JSON.parse(b)]);
        r.statusCode = answer[0];
        r.end(answer[1]);
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as any).port}/send`;
    const ch = pushplusChannel(url, 'secrettoken');
    const m = { title: 't', content: 'c', to: 'friend01', callbackUrl: 'https://x/cb' };
    expect(await ch.send(m)).toMatchObject({ accepted: true, shortCode: 'abc123' });
    expect(got[0]).toEqual(['POST', 'application/json', { token: 'secrettoken', title: 't', content: 'c', template: 'html', to: 'friend01', callbackUrl: 'https://x/cb' }]);
    await ch.send({ ...m, to: null });
    expect(got[1][2]).not.toHaveProperty('to');
    answer = [200, '{"code":903,"msg":"无效的用户令牌 secrettoken","data":null}'];
    const bad = await ch.send(m);
    expect(bad).toMatchObject({ accepted: false, misconfigured: true, blocked: false });
    expect(bad.error).not.toContain('secrettoken');
    answer = [200, '{"code":900,"msg":"受限"}'];
    expect(await ch.send(m)).toMatchObject({ blocked: true });
    answer = [502, '<html>'];
    expect((await ch.send(m)).error).toContain('502');
    srv.close();
    srv.closeAllConnections();
    expect((await ch.send(m)).error).toBe('连不上 PushPlus');
  });
});
