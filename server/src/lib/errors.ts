/** 给用户看的错误：status 是 HTTP 状态码，message 是中文提示。 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** 附带给页面用的信息，比如"已经有的那一条"的编号 */
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string) => new AppError(400, msg);
export const unauthorized = (msg = '请先登录') => new AppError(401, msg);
export const forbidden = (msg = '没有权限做这个操作') => new AppError(403, msg);
export const notFound = (msg = '找不到这条记录') => new AppError(404, msg);
export const conflict = (msg: string, data?: Record<string, unknown>) => new AppError(409, msg, data);
