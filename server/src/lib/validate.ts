import type { z } from 'zod';
import { badRequest } from './errors.js';

const HAS_CHINESE = /[一-龥]/;

/** 校验请求内容。不合格时用我们写的中文提示报错；库自带的英文提示一律换成通用中文提示。 */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const msg = r.error.issues.map((i) => i.message).find((m) => HAS_CHINESE.test(m));
    throw badRequest(msg ?? '填写的内容不正确');
  }
  return r.data;
}
