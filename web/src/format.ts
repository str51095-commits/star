/** 时间一律按北京时间显示。 */
const TZ = 'Asia/Shanghai';

function parts(d: Date) {
  const p = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), mi: get('minute') };
}

export function fmtTime(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  const x = parts(d);
  return `${x.y}-${x.m}-${x.d} ${x.h}:${x.mi}`;
}

/** 近的时间说"今天 14:03""昨天 09:10"，远的给日期。 */
export function fmtRelative(v: string | Date | null | undefined): string {
  if (!v) return '从未';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  const x = parts(d);
  const today = parts(new Date());
  const yest = parts(new Date(Date.now() - 86400000));
  const hm = `${x.h}:${x.mi}`;
  if (x.y === today.y && x.m === today.m && x.d === today.d) return `今天 ${hm}`;
  if (x.y === yest.y && x.m === yest.m && x.d === yest.d) return `昨天 ${hm}`;
  if (x.y === today.y) return `${Number(x.m)}月${Number(x.d)}日 ${hm}`;
  return `${x.y}-${x.m}-${x.d}`;
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 把浏览器标识翻译成"iPhone 微信"这样的话 */
export function describeDevice(ua: string | null): string {
  if (!ua) return '未知设备';
  const app = /MicroMessenger/i.test(ua) ? '微信' : /wxwork/i.test(ua) ? '企业微信' : '浏览器';
  let os = '电脑';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/HarmonyOS|OpenHarmony/i.test(ua)) os = '鸿蒙手机';
  else if (/Android/i.test(ua)) os = '安卓手机';
  else if (/Windows/i.test(ua)) os = 'Windows 电脑';
  else if (/Macintosh/i.test(ua)) os = 'Mac 电脑';
  return `${os} · ${app}`;
}

export function isWeChat(): boolean {
  return /MicroMessenger/i.test(navigator.userAgent);
}

/** 2026-12-15 → 12-15，不是今年的带上年份 */
export function fmtDay(d: string): string {
  return d.startsWith(String(new Date().getFullYear())) ? d.slice(5) : d;
}

/** 账号每 4 位空一格，方便核对；看不了完整账号的显示后 4 位 */
export function accountText(a: { account: string | null; tail: string; full: boolean }): string {
  if (a.account) return a.account.replace(/(.{4})(?=.)/g, '$1 ');
  return a.full ? `尾号 ${a.tail}（解不开完整账号，请联系管理员）` : `尾号 ${a.tail}`;
}

export const orderTag = {
  draft: 'default',
  to_fill: 'warning',
  pending: 'primary',
  rejected: 'danger',
  to_pay: 'success',
  revising: 'warning',
  to_receive: 'primary',
  partial: 'primary',
  to_invoice: 'warning',
  done: 'success',
  voided: 'default',
} as const;

export const requestTag = { pending: 'primary', done: 'success', rejected: 'danger', cancelled: 'default' } as const;
export const expenseTag = {
  pending: 'primary',
  rejected: 'danger',
  to_pay: 'success',
  to_settle: 'warning',
  settling: 'primary',
  to_balance: 'success',
  done: 'default',
  voided: 'default',
} as const;
export const takeTag = { counting: 'warning', review: 'primary', done: 'success', voided: 'default' } as const;

export const supplierTag = { new: 'primary', normal: 'success', paused: 'warning', blacklisted: 'danger' } as const;
