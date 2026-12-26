import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError, badRequest } from '../lib/errors.js';
import type { ReadResult } from './read.js';

export type ContractReader = (file: Buffer) => Promise<ReadResult>;

const CHILD = fileURLToPath(new URL('./child.js', import.meta.url));
const TIMEOUT = 100_000;
/** 读图片比较占内存，一次只读一份，最多再排 2 份，排太久网页会断开 */
const MAX_WAITING = 2;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

/** 在单独的小程序里读合同。它拿不到数据库密码等配置，出错或卡住也不影响系统。 */
export const readInChild: ContractReader = (file) => {
  if (waiting > MAX_WAITING) return Promise.reject(new AppError(503, '现在读合同的人比较多，请等半分钟再试'));
  waiting++;
  const job = last.then(() => run(file)).finally(() => waiting--);
  last = job.catch(() => undefined);
  return job;
};

function run(file: Buffer): Promise<ReadResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=512', CHILD], { env: { NODE_ENV: 'production', ORT_DISABLE_TELEMETRY: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let log = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
    }, TIMEOUT);
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => (log = (log + b.toString()).slice(-2000)));
    // 小程序提前退出时，还没写完的内容会报错，以退出结果为准
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late) return reject(badRequest('这份合同读得太久了。请只上传有物资表格的那一页，或者自己填写'));
      let r: { ok?: ReadResult; error?: string | null };
      try {
        r = JSON.parse(Buffer.concat(out).toString('utf8'));
      } catch {
        return reject(new Error(`读合同的程序异常退出（${code}）：${log}`));
      }
      if (r.ok) return resolve(r.ok);
      reject(r.error ? badRequest(r.error) : new Error(`读合同出错：${log}`));
    });
    child.stdin.end(file);
  });
}
