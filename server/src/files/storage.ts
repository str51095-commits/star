import COS from 'cos-nodejs-sdk-v5';
import { cosConfigured, type CosConfig } from '../config.js';

/** 附件存放的地方。正式环境是腾讯云 COS 私有存储桶；没开通时为 null，页面会说明。 */
export interface FileStorage {
  put(key: string, body: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
}

export function cosStorage(cfg: CosConfig): FileStorage | null {
  if (!cosConfigured(cfg, 'files')) return null;
  const client = new COS({ SecretId: cfg.secretId, SecretKey: cfg.secretKey });
  const base = { Bucket: cfg.filesBucket, Region: cfg.region };
  return {
    async put(key, body, mime) {
      await client.putObject({ ...base, Key: key, Body: body, ContentLength: body.length, ContentType: mime });
    },
    async get(key) {
      const r = await client.getObject({ ...base, Key: key });
      return r.Body as Buffer;
    },
  };
}
