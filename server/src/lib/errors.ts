/** 给用户看的错误：status 是 HTTP 状态码，message 是中文提示。 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string) => new AppError(400, msg);
export const unauthorized = (msg = '请先登录') => new AppError(401, msg);
export const forbidden = (msg = '没有权限做这个操作') => new AppError(403, msg);
export const notFound = (msg = '找不到这条记录') => new AppError(404, msg);
export const conflict = (msg: string) => new AppError(409, msg);
