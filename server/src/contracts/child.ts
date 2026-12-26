import { writeFileSync } from 'node:fs';
import { AppError } from '../lib/errors.js';
import { readContract, readList } from './read.js';

/** 单独的小程序：从标准输入收一份合同（启动时带 list 的是材料清单），把读到的内容写到标准输出，然后退出，内存马上还给系统。 */
try {
  // 万一内存不够，让系统先停掉这个小程序，不影响数据库和别的平台
  writeFileSync('/proc/self/oom_score_adj', '1000');
} catch {
  // 不是 Linux 时没有这个文件
}
const parts: Buffer[] = [];
for await (const b of process.stdin) parts.push(b as Buffer);
let out: unknown;
try {
  out = { ok: await (process.argv[2] === 'list' ? readList : readContract)(Buffer.concat(parts)) };
} catch (err) {
  if (!(err instanceof AppError)) console.error(err);
  out = { error: err instanceof AppError ? err.message : null };
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
