/** 和后端说话的唯一入口。所有错误都变成一句中文提示。 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** 后端附带的信息，比如重复时"已经有的那一条"的编号 */
    public readonly data: Record<string, unknown> = {},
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
  const isFile = body instanceof Blob;
  if (body !== undefined) headers['content-type'] = isFile ? 'application/octet-stream' : 'application/json';

  let res: Response;
  try {
    res = await fetch('/api' + url, {
      method,
      headers,
      body: body === undefined ? undefined : isFile ? body : JSON.stringify(body),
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
      (res.status === 413 ? '文件太大' : res.status >= 500 || res.status === 0 ? '服务器出了点问题，请稍后再试' : '操作没有成功，请重试');
    if (res.status === 401 && !opts.quiet401 && url !== '/auth/login') onUnauthorized();
    throw new ApiError(res.status, msg, (data as Record<string, unknown> | null) ?? {});
  }
  return data as T;
}

export const api = {
  get: <T>(url: string, opts?: { quiet401?: boolean }) => request<T>('GET', url, undefined, opts),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  /** 直接传一个文件 */
  upload: <T>(url: string, file: Blob) => request<T>('POST', url, file),
  put: <T>(url: string, body: unknown = {}) => request<T>('PUT', url, body),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return '出了点问题，请刷新页面后重试';
}
