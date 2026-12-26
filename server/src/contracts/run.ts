import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AppError, badRequest } from '../lib/errors.js';
import type { ListResult, ReadResult } from './read.js';

export type ContractReader = (file: Buffer) => Promise<ReadResult>;
export type ListReader = (file: Buffer) => Promise<ListResult>;

const CHILD = fileURLToPath(new URL('./child.js', import.meta.url));
const TIMEOUT = 100_000;
/** 读图片比较占内存，一次只读一份，最多再排 2 份，排太久网页会断开 */
const MAX_WAITING = 2;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

/** 在单独的小程序里读合同、读材料清单。它拿不到数据库密码等配置，出错或卡住也不影响系统。 */
export const readInChild: ContractReader = (file) => queue<ReadResult>(file, 'contract');
export const readListInChild: ListReader = (file) => queue<ListResult>(file, 'list');

function queue<T>(file: Buffer, kind: 'contract' | 'list'): Promise<T> {
  if (waiting > MAX_WAITING) return Promise.reject(new AppError(503, '现在读文件的人比较多，请等半分钟再试'));
  waiting++;
  const job = last.then(() => run<T>(file, kind)).finally(() => waiting--);
  last = job.catch(() => undefined);
  return job;
}

function run<T>(file: Buffer, kind: 'contract' | 'list'): Promise<T> {
  const what = kind === 'list' ? '清单' : '合同';
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=512', CHILD, kind], { env: { NODE_ENV: 'production', ORT_DISABLE_TELEMETRY: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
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
      if (late) return reject(badRequest(`这份${what}读得太久了。请只上传有物资表格的那一页，或者自己填写`));
      let r: { ok?: T; error?: string | null };
      try {
        r = JSON.parse(Buffer.concat(out).toString('utf8'));
      } catch {
        return reject(new Error(`读${what}的程序异常退出（${code}）：${log}`));
      }
      if (r.ok) return resolve(r.ok);
      reject(r.error ? badRequest(r.error) : new Error(`读${what}出错：${log}`));
    });
    child.stdin.end(file);
  });
}
