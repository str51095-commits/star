// 管理员自己忘了密码、又没有别的管理员时，在服务器上重置：
//   docker compose run --rm app node dist/cli/reset-password.js
import { revokeUserSessions } from '../auth/session.js';
import { loadConfig } from '../config.js';
import { createDb } from '../db/index.js';
import { writeLog } from '../lib/oplog.js';
import { hashPassword } from '../lib/password.js';
import { normalizePhone } from '../lib/phone.js';
import { tempPassword } from '../lib/tokens.js';
import { ask } from './prompt.js';

const db = createDb(loadConfig().db, { connectionLimit: 1 });

async function main(): Promise<number> {
  const phone = normalizePhone(await ask('要重置密码的手机号：'));
  const user = await db.selectFrom('users').select(['id', 'name', 'status']).where('phone', '=', phone).executeTakeFirst();
  if (!user) {
    console.log('系统里没有这个手机号。');
    return 1;
  }
  const confirm = await ask(`确定要重置"${user.name}"的密码吗？输入 y 确认：`);
  if (confirm.toLowerCase() !== 'y') {
    console.log('已取消。');
    return 1;
  }
  const pw = tempPassword();
  await db
    .updateTable('users')
    .set({
      password_hash: await hashPassword(pw),
      must_change_password: 1,
      failed_login_count: 0,
      locked_until: null,
      password_changed_at: new Date(),
    })
    .where('id', '=', user.id)
    .execute();
  await revokeUserSessions(db, user.id, 'password_reset');
  await writeLog(db, { targetType: 'user', targetId: user.id, action: 'cli_reset_password' });
  console.log(`✓ 临时密码：${pw}`);
  console.log('  用它登录后，系统会要求马上改成新密码。');
  if (user.status !== 'active') console.log(`  注意：这个账号目前的状态不是"正常"（${user.status}），还不能登录。`);
  return 0;
}

main()
  .then(async (code) => {
    await db.destroy();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error('✗ 重置失败：', err instanceof Error ? err.message : err);
    await db.destroy();
    process.exit(1);
  });
