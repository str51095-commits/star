/** 和后端一样用整数算钱，不用浮点数。这里只管显示，最终金额以后端算的为准。 */
export function toScaled(input: string, scale: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d*))?$/.exec(input.replace(/[,，\s]/g, ''));
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > scale) return null;
  return BigInt(m[1]!) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0') || '0');
}

export function fromScaled(v: bigint, scale: number, minFrac = 0): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, '0');
  let frac = s.slice(s.length - scale);
  while (frac.length > minFrac && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${neg ? '-' : ''}${s.slice(0, s.length - scale)}${frac ? '.' + frac : ''}`;
}

const divRound = (a: bigint, b: bigint) => (a * 2n + b) / (b * 2n);

/** 小计（分）；没填好时是 null */
export function lineFen(price: string, quantity: string, factor: string): bigint | null {
  const p = toScaled(price, 6);
  const q = toScaled(quantity, 3);
  const f = toScaled(factor, 6);
  return p === null || q === null || f === null ? null : divRound(p * q * f, 10n ** 13n);
}

/** 数量换成计价数量：100 块 → 55000 W */
export function priceQuantity(quantity: string, factor: string): string | null {
  const q = toScaled(quantity, 3);
  const f = toScaled(factor, 6);
  return q === null || f === null ? null : fromScaled(q * f, 9);
}

/** 加上千分位：58200.00 → 58,200.00 */
export function comma(v: string): string {
  const [int, frac] = v.split('.');
  return int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac === undefined ? '' : '.' + frac);
}
export const fenText = (fen: bigint) => comma(fromScaled(fen, 2, 2));

/** 比上次涨跌多少（和后端算法一样） */
export function change(price: string, last: string): { diff: string; pct: string; over: boolean } | null {
  const p = toScaled(price, 6);
  const l = toScaled(last, 6);
  if (!p || !l) return null;
  const d = p - l;
  const abs = d < 0n ? -d : d;
  const sign = d > 0n ? '+' : d < 0n ? '-' : '';
  return { diff: sign + fromScaled(abs, 6, 2), pct: sign + fromScaled(divRound(abs * 1000n, l), 1, 1), over: p * 10n > l * 11n };
}
