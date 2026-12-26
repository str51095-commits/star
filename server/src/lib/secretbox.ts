import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError } from './errors.js';

/**
 * 收款账号加密（AES-256-GCM）。密钥只在服务器的 .env 里，数据库和备份里都只有密文。
 * context 写明这段内容属于谁，密文被挪到别的供应商名下就解不开。
 */
export class SecretBox {
  private key: Buffer | null;
  constructor(base64Key: string) {
    const k = Buffer.from(base64Key, 'base64');
    this.key = k.length === 32 ? k : null;
  }

  seal(text: string, context: string): string {
    if (!this.key) throw new AppError(500, '服务器还没有设置加密密钥，不能保存收款账号');
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(context));
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
  }

  /** 解不开（密钥换过了、内容被改过）返回 null */
  open(sealed: string, context: string): string | null {
    if (!this.key || !sealed.startsWith('v1:')) return null;
    try {
      const b = Buffer.from(sealed.slice(3), 'base64');
      const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(context));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}
