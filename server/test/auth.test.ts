import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createUser, setup, type Ctx } from './helpers.js';

let ctx: Ctx;
let adminId: number;

beforeAll(async () => {
  ctx = await setup();
  adminId = await createUser(ctx.db, { name: '管理员', phone: '13800000001', roles: ['admin'] });
});

afterAll(async () => {
  await ctx.close();
});

describe('数据库权限', () => {
  it('程序账号不能删除任何记录', async () => {
    await expect(sql`delete from users where id = 0`.execute(ctx.db)).rejects.toThrow(/DELETE command denied/);
    await expect(sql`delete from sessions where id = 0`.execute(ctx.db)).rejects.toThrow(/DELETE command denied/);
  });

  it('操作记录不能修改', async () => {
    await expect(sql`update operation_logs set action = 'x' where id = 0`.execute(ctx.db)).rejects.toThrow(
      /UPDATE command denied/,
    );
  });

  it('不能建表或删表', async () => {
    await expect(sql`drop table settings`.execute(ctx.db)).rejects.toThrow(/DROP command denied/);
  });
});

describe('扫码注册 → 审核 → 登录', () => {
  it('完整流程', async () => {
    const admin = new Client(ctx.app);
    await admin.login('13800000001');

    const inv = await admin.post('/api/admin/invites');
    expect(inv.statusCode).toBe(200);
    const { code } = inv.json();

    const guest = new Client(ctx.app);
    const info = await guest.get(`/api/auth/invite/${code}`);
    expect(info.statusCode).toBe(200);
    expect(info.json().company).toBe('宁夏星昊光电');

    const reg = await guest.post('/api/auth/register', {
      code,
      name: ' 张三 ',
      phone: '139 0000 0002',
      password: 'zhang1234',
    });
    expect(reg.statusCode).toBe(200);

    // 没通过审核不能登录，也看不到任何数据
    const early = await guest.post('/api/auth/login', { phone: '13900000002', password: 'zhang1234' });
    expect(early.statusCode).toBe(403);
    expect(early.json().error).toContain('等待管理员审核');
    expect((await guest.get('/api/todos')).statusCode).toBe(401);

    const list = await admin.get('/api/admin/users?status=pending');
    const pending = list.json().users.find((u: { phone: string }) => u.phone === '13900000002');
    expect(pending.name).toBe('张三');

    const todos = await admin.get('/api/todos');
    expect(todos.json().items.map((i: { key: string }) => i.key)).toContain('pending_users');

    const ok = await admin.post(`/api/admin/users/${pending.id}/approve`, { roles: ['buyer', 'warehouse'] });
    expect(ok.statusCode).toBe(200);

    const login = await guest.post('/api/auth/login', { phone: '13900000002', password: 'zhang1234' });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.roles.sort()).toEqual(['buyer', 'warehouse']);
    expect(login.headers['set-cookie']).toMatch(/HttpOnly/);
    expect(login.headers['set-cookie']).toMatch(/Max-Age=2592000/);

    const me = await guest.get('/api/auth/me');
    expect(me.json().user.roleLabels.sort()).toEqual(['仓管', '采购员'].sort());

    // 普通员工不能进管理页面
    expect((await guest.get('/api/admin/users')).statusCode).toBe(403);
    expect((await guest.post('/api/admin/invites')).statusCode).toBe(403);
  });

  it('注册时检查邀请码、手机号、密码', async () => {
    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    const { code, id } = (await admin.post('/api/admin/invites')).json();
    const guest = new Client(ctx.app);

    const badPhone = await guest.post('/api/auth/register', { code, name: '李四', phone: '12345', password: 'li123456' });
    expect(badPhone.json().error).toContain('手机号格式不对');

    const weak = await guest.post('/api/auth/register', { code, name: '李四', phone: '13900000003', password: '12345678' });
    expect(weak.json().error).toContain('字母和数字');

    const noName = await guest.post('/api/auth/register', { code, name: '  ', phone: '13900000003', password: 'li123456' });
    expect(noName.json().error).toBe('请填写姓名');

    const dup = await guest.post('/api/auth/register', { code, name: '王五', phone: '13800000001', password: 'wang1234' });
    expect(dup.statusCode).toBe(409);

    await admin.post(`/api/admin/invites/${id}/revoke`);
    const revoked = await guest.post('/api/auth/register', { code, name: '李四', phone: '13900000003', password: 'li123456' });
    expect(revoked.json().error).toContain('失效');
    expect((await guest.get(`/api/auth/invite/${code}`)).statusCode).toBe(400);

    const { code: code2, id: id2 } = (await admin.post('/api/admin/invites')).json();
    await ctx.db.updateTable('invite_codes').set({ expires_at: new Date(Date.now() - 1000) }).where('id', '=', id2).execute();
    const expired = await guest.post('/api/auth/register', { code: code2, name: '李四', phone: '13900000003', password: 'li123456' });
    expect(expired.json().error).toContain('失效');

    const invites = (await admin.get('/api/admin/invites')).json().invites;
    expect(invites.find((i: { id: number }) => i.id === id).state).toBe('revoked');
    expect(invites.find((i: { id: number }) => i.id === id2).code).toBeNull();
  });

  it('管理员可以拒绝注册', async () => {
    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    const pid = await createUser(ctx.db, { phone: '13900000009', status: 'pending' });
    expect((await admin.post(`/api/admin/users/${pid}/reject`, { reason: '不是本公司员工' })).statusCode).toBe(200);
    const res = await new Client(ctx.app).post('/api/auth/login', { phone: '13900000009', password: 'abc12345' });
    expect(res.json().error).toContain('没有通过');
  });
});

describe('登录安全', () => {
  it('连续输错 5 次锁定 15 分钟', async () => {
    const uid = await createUser(ctx.db, { phone: '13900000010' });
    const c = new Client(ctx.app);
    for (let i = 1; i <= 4; i++) {
      const r = await c.post('/api/auth/login', { phone: '13900000010', password: 'wrong123' });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toContain(`再输错 ${5 - i} 次`);
    }
    const fifth = await c.post('/api/auth/login', { phone: '13900000010', password: 'wrong123' });
    expect(fifth.statusCode).toBe(423);
    // 锁定期间密码对了也不行
    const locked = await c.post('/api/auth/login', { phone: '13900000010', password: 'abc12345' });
    expect(locked.statusCode).toBe(423);
    expect(locked.json().error).toMatch(/请 1[45] 分钟后再试/);

    // 时间过了自动解锁
    await ctx.db.updateTable('users').set({ locked_until: new Date(Date.now() - 1000) }).where('id', '=', uid).execute();
    expect((await c.post('/api/auth/login', { phone: '13900000010', password: 'abc12345' })).statusCode).toBe(200);
    const u = await ctx.db.selectFrom('users').select(['failed_login_count', 'locked_until']).where('id', '=', uid).executeTakeFirstOrThrow();
    expect(u.failed_login_count).toBe(0);
    expect(u.locked_until).toBeNull();
  });

  it('不存在的手机号给出同样的提示', async () => {
    const r = await new Client(ctx.app).post('/api/auth/login', { phone: '13999999999', password: 'abc12345' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('手机号或密码错误');
  });

  it('修改类请求必须来自本站', async () => {
    const noHeader = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { phone: '1', password: '1' } });
    expect(noHeader.statusCode).toBe(403);
    const foreign = await new Client(ctx.app).post(
      '/api/auth/login',
      { phone: '13800000001', password: 'abc12345' },
      { origin: 'https://evil.example.com' },
    );
    expect(foreign.statusCode).toBe(403);
  });

  it('凭证过期后要重新登录', async () => {
    await createUser(ctx.db, { phone: '13900000011' });
    const c = new Client(ctx.app);
    await c.login('13900000011');
    expect((await c.get('/api/auth/me')).statusCode).toBe(200);
    await ctx.db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('user_id', '=', (await ctx.db.selectFrom('users').select('id').where('phone', '=', '13900000011').executeTakeFirstOrThrow()).id)
      .execute();
    expect((await c.get('/api/auth/me')).statusCode).toBe(401);
  });

  it('退出登录后凭证失效', async () => {
    await createUser(ctx.db, { phone: '13900000012' });
    const c = new Client(ctx.app);
    await c.login('13900000012');
    const saved = c.cookie;
    await c.post('/api/auth/logout');
    c.cookie = saved;
    expect((await c.get('/api/auth/me')).statusCode).toBe(401);
  });
});

describe('停用、重置密码、改密码', () => {
  it('停用后所有设备立即退出，恢复后能重新登录', async () => {
    const uid = await createUser(ctx.db, { phone: '13900000020' });
    const phone1 = new Client(ctx.app);
    const phone2 = new Client(ctx.app);
    await phone1.login('13900000020');
    await phone2.login('13900000020');

    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    expect((await admin.post(`/api/admin/users/${uid}/disable`, { reason: '离职' })).statusCode).toBe(200);

    expect((await phone1.get('/api/auth/me')).statusCode).toBe(401);
    expect((await phone2.get('/api/auth/me')).statusCode).toBe(401);
    const again = await new Client(ctx.app).post('/api/auth/login', { phone: '13900000020', password: 'abc12345' });
    expect(again.json().error).toContain('已停用');

    // 历史记录保留
    const detail = (await admin.get(`/api/admin/users/${uid}`)).json();
    expect(detail.user.status).toBe('disabled');
    expect(detail.logs.map((l: { action: string }) => l.action)).toContain('disable');

    expect((await admin.post(`/api/admin/users/${uid}/enable`)).statusCode).toBe(200);
    await phone1.login('13900000020');
  });

  it('管理员重置密码后，员工用临时密码登录必须先改密码', async () => {
    const uid = await createUser(ctx.db, { phone: '13900000021' });
    const old = new Client(ctx.app);
    await old.login('13900000021');

    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    const r = await admin.post(`/api/admin/users/${uid}/reset-password`);
    const temp = r.json().tempPassword as string;
    expect(temp).toMatch(/^[a-z2-9]{8}$/);
    expect((await old.get('/api/auth/me')).statusCode).toBe(401);

    // 临时密码不会写进操作记录
    const logs = await ctx.db.selectFrom('operation_logs').select('detail').where('target_id', '=', String(uid)).execute();
    expect(JSON.stringify(logs)).not.toContain(temp);

    const c = new Client(ctx.app);
    const login = await c.post('/api/auth/login', { phone: '13900000021', password: temp });
    expect(login.json().user.mustChangePassword).toBe(true);
    expect((await c.get('/api/todos')).statusCode).toBe(403);

    const bad = await c.post('/api/auth/password', { oldPassword: temp, newPassword: 'short' });
    expect(bad.json().error).toContain('至少 8 位');
    const ok = await c.post('/api/auth/password', { oldPassword: temp, newPassword: 'newpass123' });
    expect(ok.statusCode).toBe(200);
    expect((await c.get('/api/todos')).statusCode).toBe(200);
    expect((await c.get('/api/auth/me')).json().user.mustChangePassword).toBe(false);
  });

  it('自己改密码：当前设备保持登录，其他设备退出', async () => {
    await createUser(ctx.db, { phone: '13900000022' });
    const a = new Client(ctx.app);
    const b = new Client(ctx.app);
    await a.login('13900000022');
    await b.login('13900000022');
    const wrongOld = await a.post('/api/auth/password', { oldPassword: 'nope1234', newPassword: 'newpass123' });
    expect(wrongOld.json().error).toBe('原密码不对');
    const same = await a.post('/api/auth/password', { oldPassword: 'abc12345', newPassword: 'abc12345' });
    expect(same.json().error).toContain('不能和原密码一样');
    const ok = await a.post('/api/auth/password', { oldPassword: 'abc12345', newPassword: 'newpass123' });
    expect(ok.json().otherDevicesLoggedOut).toBe(1);
    expect((await a.get('/api/auth/me')).statusCode).toBe(200);
    expect((await b.get('/api/auth/me')).statusCode).toBe(401);
    await new Client(ctx.app).login('13900000022', 'newpass123');
  });
});

describe('角色和管理员保护', () => {
  it('分配和取消角色，取消只做标记', async () => {
    const uid = await createUser(ctx.db, { phone: '13900000030', roles: ['buyer'] });
    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    expect((await admin.put(`/api/admin/users/${uid}/roles`, { roles: ['finance', 'gm'] })).statusCode).toBe(200);
    const roles = await ctx.db.selectFrom('user_roles').selectAll().where('user_id', '=', uid).execute();
    expect(roles.filter((r) => !r.revoked_at).map((r) => r.role).sort()).toEqual(['finance', 'gm']);
    expect(roles.find((r) => r.role === 'buyer')?.revoked_at).not.toBeNull();

    // 角色可以取消后再加回来
    expect((await admin.put(`/api/admin/users/${uid}/roles`, { roles: ['buyer'] })).statusCode).toBe(200);
    expect((await admin.put(`/api/admin/users/${uid}/roles`, { roles: ['buyer', 'gm'] })).statusCode).toBe(200);

    const bad = await admin.put(`/api/admin/users/${uid}/roles`, { roles: ['boss'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('角色不正确');
  });

  it('改员工姓名：只有总经理和管理员能改，手机号和登录不受影响，旧名字留在记录里', async () => {
    const uid = await createUser(ctx.db, { name: '写错的名字', phone: '13900000031', roles: ['buyer'] });
    await createUser(ctx.db, { phone: '13900000032', roles: ['gm'] });
    const [admin, gm, him] = [1, 2, 3].map(() => new Client(ctx.app, '10.0.0.8')) as [Client, Client, Client];
    await admin.login('13800000001');
    await gm.login('13900000032');
    await him.login('13900000031');
    const url = `/api/admin/users/${uid}/name`;
    expect((await him.put(url, { name: '自己改' })).statusCode).toBe(403);
    expect((await admin.put(url, { name: '  ' })).json().error).toBe('请填写姓名');
    expect((await admin.put(url, { name: '长'.repeat(21) })).statusCode).toBe(400);
    expect((await admin.put('/api/admin/users/999999/name', { name: '没有' })).statusCode).toBe(404);
    expect((await admin.put(url, { name: ' 王小明 ' })).statusCode).toBe(200);
    expect((await admin.put(url, { name: '王小明' })).statusCode).toBe(200);
    expect((await gm.put(url, { name: '王晓明' })).statusCode).toBe(200);
    // 不用重新登录，马上显示新名字
    expect((await him.get('/api/auth/me')).json().user).toMatchObject({ name: '王晓明', phone: '13900000031' });
    const logs = (await admin.get(`/api/admin/users/${uid}`)).json().logs.filter((l: any) => l.action === 'rename');
    expect(logs.map((l: any) => [l.actionLabel, l.detail.from, l.detail.to])).toEqual([['修改姓名', '王小明', '王晓明'], ['修改姓名', '写错的名字', '王小明']]);
  });

  it('不能停用自己，不能去掉最后一个管理员', async () => {
    const admin = new Client(ctx.app);
    await admin.login('13800000001');
    expect((await admin.post(`/api/admin/users/${adminId}/disable`)).json().error).toBe('不能停用自己');
    const r = await admin.put(`/api/admin/users/${adminId}/roles`, { roles: ['gm'] });
    expect(r.json().error).toBe('至少要保留一个管理员');
    const me = (await admin.get('/api/auth/me')).json();
    expect(me.user.roles).toContain('admin');
    expect((await admin.post(`/api/admin/users/${adminId}/reset-password`)).statusCode).toBe(400);
  });
});

describe('网页文件', () => {
  it('前端路由都返回 index.html，接口找不到返回中文提示', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'xh-web-'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>星昊采购</title>');
    const { buildApp } = await import('../src/app.js');
    const app = await buildApp({ config: { ...ctx.config, staticDir: dir }, db: ctx.db });
    const page = await app.inject({ method: 'GET', url: '/register?code=abc' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('星昊采购');
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    const api = await app.inject({ method: 'GET', url: '/api/nothing' });
    expect(api.statusCode).toBe(404);
    expect(api.json().error).toBe('找不到这个页面');
    // 不存在的脚本文件不能拿网页顶替
    const asset = await app.inject({ method: 'GET', url: '/assets/old-123.js' });
    expect(asset.statusCode).toBe(404);
    expect(asset.headers['content-type']).toContain('text/plain');
    await app.close();
  });
});
