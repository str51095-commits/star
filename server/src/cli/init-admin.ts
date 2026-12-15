// 部署时创建第一个管理员：
//   docker compose run --rm app node dist/cli/init-admin.js
import { loadConfig } from '../config.js';
import { createDb } from '../db/index.js';
import { writeLog } from '../lib/oplog.js';
import { checkPasswordRule, hashPassword } from '../lib/password.js';
import { isValidPhone, normalizePhone } from '../lib/phone.js';
import { ask } from './prompt.js';

const db = createDb(loadConfig().db, { connectionLimit: 1 });

async function main(): Promise<number> {
  const admins = await db
    .selectFrom('user_roles as r')
    .innerJoin('users as u', 'u.id', 'r.user_id')
    .select(['u.name', 'u.phone'])
    .where('r.role', '=', 'admin')
    .where('r.revoked_at', 'is', null)
    .where('u.status', '=', 'active')
    .execute();
  if (admins.length) {
    console.log(`系统里已经有管理员了：${admins.map((a) => a.name).join('、')}。`);
    console.log('如果忘了密码，请运行：bash deploy/reset-password.sh');
    return 1;
  }

  console.log('—— 创建第一个管理员 ——');
  let name = '';
  while (!name || name.length > 20) {
    name = await ask('姓名：');
    if (!name) console.log('  请填写姓名');
    else if (name.length > 20) console.log('  姓名最多 20 个字');
  }
  let phone = '';
  while (!isValidPhone(phone)) {
    phone = normalizePhone(await ask('手机号（以后用它登录）：'));
    if (!isValidPhone(phone)) console.log('  手机号格式不对，请填 11 位手机号');
  }
  const exists = await db.selectFrom('users').select('id').where('phone', '=', phone).executeTakeFirst();
  if (exists) {
    console.log('这个手机号已经在系统里了，不能重复创建。');
    return 1;
  }
  let password = '';
  for (;;) {
    password = await ask('设置密码（至少 8 位，要有字母和数字，输入时不显示）：', { hidden: true });
    const err = checkPasswordRule(password);
    if (err) {
      console.log(`  ${err}`);
      continue;
    }
    const again = await ask('再输一次密码：', { hidden: true });
    if (again !== password) {
      console.log('  两次输入的密码不一样，请重新设置');
      continue;
    }
    break;
  }

  const now = new Date();
  await db.transaction().execute(async (trx) => {
    const r = await trx
      .insertInto('users')
      .values({
        name,
        phone,
        password_hash: await hashPassword(password),
        status: 'active',
        approved_at: now,
        password_changed_at: now,
      })
      .executeTakeFirstOrThrow();
    const id = Number(r.insertId);
    await trx.insertInto('user_roles').values({ user_id: id, role: 'admin' }).execute();
    await writeLog(trx, { targetType: 'user', targetId: id, action: 'init_admin', toStatus: 'active' });
  });
  console.log(`✓ 管理员"${name}"创建好了。用手机号 ${phone} 和刚才的密码登录。`);
  console.log('  登录后可以在"员工管理"里给自己加上其他角色（比如总经理）。');
  return 0;
}

main()
  .then(async (code) => {
    await db.destroy();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error('✗ 创建失败：', err instanceof Error ? err.message : err);
    await db.destroy();
    process.exit(1);
  });
