import type { FastifyRequest } from 'fastify';
import { notFound } from './errors.js';

/** 网址里的编号，比如 /materials/12 */
export function idParam(req: FastifyRequest, name = 'id'): number {
  const id = Number((req.params as Record<string, string>)[name]);
  if (!Number.isInteger(id) || id <= 0 || id > 4294967295) throw notFound();
  return id;
}

/** 列表页的搜索词和翻页 */
export function pageQuery(req: FastifyRequest): { q: string; limit: number; offset: number } {
  const query = req.query as Record<string, string | undefined>;
  const int = (v: string | undefined, dflt: number, max: number) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : dflt;
  };
  return {
    q: String(query.q ?? '').slice(0, 100),
    limit: Math.max(1, int(query.limit, 30, 100)),
    offset: int(query.offset, 0, 1_000_000),
  };
}
