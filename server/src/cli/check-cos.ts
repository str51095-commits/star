// 检查腾讯云 COS 设置是否正确：能不能写进、读出存储桶，存储桶是不是私有的。
//   bash deploy/config-cos.sh 最后会自动运行；也可以单独运行：
//   docker compose run --rm --no-deps worker node dist/cli/check-cos.js
import COS from 'cos-nodejs-sdk-v5';
import { loadConfig } from '../config.js';

const cfg = loadConfig().cos;

function explain(err: unknown): string {
  const e = err as { code?: string; message?: string; statusCode?: number };
  const code = e?.code ?? '';
  const hints: Record<string, string> = {
    NoSuchBucket: '存储桶不存在：检查存储桶名称（要带 -125 开头那串数字）和地域是否填对',
    InvalidAccessKeyId: 'SecretId 不对，或者这个密钥已经被删除/停用',
    SignatureDoesNotMatch: 'SecretKey 不对（注意不要多复制空格）',
    AccessDenied: '没有权限：检查子用户是否关联了 QcloudCOSDataReadOnly 和 QcloudCOSDataWriteOnly 两个策略',
    RequestTimeTooSkewed: '服务器时间不准：请联系我',
    ENOTFOUND: '连不上 COS：检查地域是否填对（例如 ap-guangzhou、ap-beijing），存储桶名称是否完整',
    ETIMEDOUT: '连接 COS 超时：稍后再试；一直这样请联系我',
    ECONNREFUSED: '连接 COS 被拒绝：稍后再试；一直这样请联系我',
  };
  return `${hints[code] ?? '未知错误'}（${code || e?.statusCode || ''} ${e?.message ?? ''}）`.trim();
}

async function checkBucket(client: COS, label: string, bucket: string): Promise<boolean> {
  if (!bucket) {
    console.log(`– ${label}：还没填，跳过`);
    return true;
  }
  const key = 'healthcheck/cos-check.txt';
  try {
    await client.putObject({
      Bucket: bucket,
      Region: cfg.region,
      Key: key,
      Body: `采购系统 COS 检查 ${new Date().toISOString()}\n`,
    });
    console.log(`✓ ${label}（${bucket}）：可以写入`);
  } catch (err) {
    console.log(`✗ ${label}（${bucket}）：写入失败。${explain(err)}`);
    return false;
  }
  try {
    await client.getObject({ Bucket: bucket, Region: cfg.region, Key: key });
    console.log(`✓ ${label}：可以读取`);
  } catch (err) {
    console.log(`✗ ${label}：读取失败，传上去的文件会打不开。${explain(err)}`);
    return false;
  }
  // 不带密钥直接访问，应该被拒绝（说明存储桶是私有的）
  try {
    const res = await fetch(`https://${bucket}.cos.${cfg.region}.myqcloud.com/${key}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 200) {
      console.log(`✗ ${label}：别人不用密码就能下载里面的文件！请在 COS 控制台把这个存储桶的"访问权限"改成"私有读写"`);
      return false;
    }
    console.log(`✓ ${label}：是私有的，外人打不开`);
  } catch {
    console.log(`– ${label}：没法从外网检查是否私有（可以忽略，请在控制台确认是"私有读写"）`);
  }
  return true;
}

async function main(): Promise<number> {
  if (!cfg.secretId || !cfg.secretKey || !cfg.region) {
    console.log('COS 还没设置（缺 SecretId / SecretKey / 地域）。请运行：bash deploy/config-cos.sh');
    return 1;
  }
  const client = new COS({ SecretId: cfg.secretId, SecretKey: cfg.secretKey });
  const a = await checkBucket(client, '备份存储桶', cfg.backupBucket);
  const b = await checkBucket(client, '附件存储桶', cfg.filesBucket);
  return a && b ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('✗ 检查出错：', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
