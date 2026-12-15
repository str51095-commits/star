import bcrypt from 'bcryptjs';

const COST = 10;

/** 密码规则：至少 8 位，同时包含字母和数字。返回 null 表示合格，否则返回中文提示。 */
export function checkPasswordRule(pw: string): string | null {
  if (typeof pw !== 'string' || pw.length < 8) return '密码至少 8 位';
  if (pw.length > 64) return '密码最多 64 位';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return '密码要同时包含字母和数字';
  return null;
}

export function hashPassword(pw: string): Promise<string> {
  return bcrypt.hash(pw, COST);
}

export function verifyPassword(pw: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pw, hash);
}

/** 用户不存在时也做一次同样耗时的比较，避免通过响应快慢猜出手机号是否注册。 */
const DUMMY_HASH = bcrypt.hashSync('dummy-password-0', COST);
export async function dummyVerify(pw: string): Promise<void> {
  await bcrypt.compare(pw, DUMMY_HASH);
}
