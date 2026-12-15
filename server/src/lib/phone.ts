/** 去掉空格、横线和 +86 前缀，得到 11 位手机号。 */
export function normalizePhone(input: string): string {
  let p = String(input ?? '').replace(/[\s\-()（）]/g, '');
  if (p.startsWith('+86')) p = p.slice(3);
  else if (p.startsWith('0086')) p = p.slice(4);
  return p;
}

export function isValidPhone(p: string): boolean {
  return /^1[3-9]\d{9}$/.test(p);
}

/** 138****5678 */
export function maskPhone(p: string): string {
  return p.length === 11 ? `${p.slice(0, 3)}****${p.slice(7)}` : p;
}
