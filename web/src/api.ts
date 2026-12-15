/** 和后端说话的唯一入口。所有错误都变成一句中文提示。 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, url: string, body?: unknown, opts: { quiet401?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  // 后端要求所有"改数据"的请求都带上这个头，防止别的网站冒用你的登录
  if (method !== 'GET') headers['x-requested-with'] = 'xh';
  if (body !== undefined) headers['content-type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch('/api' + url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, '网络连不上，请检查手机网络后再试');
  }

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // 没有内容
  }
  if (!res.ok) {
    const msg =
      (data as { error?: string } | null)?.error ??
      (res.status >= 500 || res.status === 0 ? '服务器出了点问题，请稍后再试' : '操作没有成功，请重试');
    if (res.status === 401 && !opts.quiet401 && url !== '/auth/login') onUnauthorized();
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  get: <T>(url: string, opts?: { quiet401?: boolean }) => request<T>('GET', url, undefined, opts),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown = {}) => request<T>('PUT', url, body),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return '出了点问题，请刷新页面后重试';
}
