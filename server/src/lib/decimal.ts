// 定点小数：用整数运算，不用浮点数。
// 单价最多 6 位小数，数量最多 3 位小数。

const PATTERN = /^(\d{1,12})(?:\.(\d+))?$/;

/** 把"1,234.50"这样的文字变成放大 10^scale 倍的整数；格式不对或小数位太多返回 null。 */
export function toScaled(input: string, scale: number): bigint | null {
  const m = PATTERN.exec(input.replace(/[,，\s]/g, ''));
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > scale) return null;
  return BigInt(m[1]!) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0') || '0');
}

/** 放大过的整数变回文字，去掉末尾多余的 0，但至少保留 minFrac 位小数。 */
export function fromScaled(v: bigint, scale: number, minFrac = 0): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, '0');
  const int = s.slice(0, s.length - scale);
  let frac = scale ? s.slice(s.length - scale) : '';
  while (frac.length > minFrac && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${neg ? '-' : ''}${int}${frac ? '.' + frac : ''}`;
}

/** 数据库里取出来的 "58.200000" → "58.2" */
export function trimDecimal(v: string, minFrac = 0): string {
  const scaled = toScaled(v, 6);
  return scaled === null ? v : fromScaled(scaled, 6, minFrac);
}

/** 四舍五入的整数除法（只用于正数） */
export function divRound(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (b * 2n);
}
