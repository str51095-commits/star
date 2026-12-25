// 推送渠道。以后换成企业微信或自己的公众号，只要再写一个 PushChannel。

export interface PushMessage {
  title: string;
  /** HTML 正文 */
  content: string;
  /** 好友令牌；空表示发给推送账号本人 */
  to: string | null;
  callbackUrl: string;
}

export interface SendResult {
  /** 对方收下了。不代表已经送到微信，要等回调。 */
  accepted: boolean;
  code: string | null;
  shortCode: string | null;
  error: string | null;
  /** 账号被限制，先停一会儿再发 */
  blocked?: boolean;
  /** 设置有问题，重试也没用，要管理员处理 */
  misconfigured?: boolean;
}

export interface PushChannel {
  send(m: PushMessage): Promise<SendResult>;
}

/** PushPlus 返回码里常见的几种，换成看得懂的话 */
const CODE_TEXT: Record<string, string> = {
  '401': '没有授权，请检查消息令牌',
  '403': '服务器 IP 没有授权，请检查 PushPlus 的安全 IP 设置',
  '888': 'PushPlus 积分不足',
  '900': '推送账号被限制（请求太多），暂停 1 小时后再发',
  '903': '消息令牌不对，请重新设置',
  '905': '推送账号没有实名认证',
};
const CONFIG_CODES = new Set(['401', '403', '888', '903', '905']);

export function pushplusChannel(url: string, token: string): PushChannel {
  return {
    async send(m) {
      let res: Response;
      let text: string;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, title: m.title, content: m.content, template: 'html', ...(m.to ? { to: m.to } : {}), callbackUrl: m.callbackUrl }),
          signal: AbortSignal.timeout(20_000),
        });
        text = await res.text();
      } catch (err) {
        const timeout = err instanceof Error && err.name === 'TimeoutError';
        return { accepted: false, code: null, shortCode: null, error: timeout ? '连接 PushPlus 超时' : '连不上 PushPlus' };
      }
      let body: { code?: unknown; msg?: unknown; data?: unknown };
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        return { accepted: false, code: String(res.status), shortCode: null, error: `PushPlus 返回了看不懂的内容（${res.status}）` };
      }
      const code = String(body.code ?? res.status);
      if (code === '200') return { accepted: true, code, shortCode: typeof body.data === 'string' ? body.data.slice(0, 100) : null, error: null };
      // 对方的说明里万一带了令牌，去掉再存
      const said = [body.msg, body.data].filter((x) => typeof x === 'string' && x).join('；').replaceAll(token, '***');
      const known = CODE_TEXT[code];
      return {
        accepted: false,
        code,
        shortCode: null,
        error: `${known ?? said ?? '发送失败'}${known && said ? `（${said}）` : ''}（返回码 ${code}）`.slice(0, 300),
        blocked: code === '900',
        misconfigured: CONFIG_CODES.has(code),
      };
    },
  };
}
