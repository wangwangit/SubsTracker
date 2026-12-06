// @ts-check
/**
 * Gotify 通知渠道（自托管）
 */
import { ok, fail, errorMessage, stripMarkdown, fetchWithTimeout, redactSecrets } from './channel.js';

/** @type {import('./channel.js').Channel} */
export const gotifyChannel = {
  name: 'gotify',

  validateConfig(config) {
    const server = config && config.GOTIFY_SERVER_URL ? String(config.GOTIFY_SERVER_URL).trim() : '';
    const token = config && config.GOTIFY_APP_TOKEN ? String(config.GOTIFY_APP_TOKEN).trim() : '';
    if (!server) return { ok: false, error: '缺少 GOTIFY_SERVER_URL' };
    if (!token) return { ok: false, error: '缺少 GOTIFY_APP_TOKEN' };
    try {
      const parsed = new URL(server);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'GOTIFY_SERVER_URL 必须以 http:// 或 https:// 开头' };
      }
    } catch {
      return { ok: false, error: 'GOTIFY_SERVER_URL 不是合法 URL' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = gotifyChannel.validateConfig(config);
    if (!v.ok) return fail('gotify', v.error || '配置无效');

    const base = String(config.GOTIFY_SERVER_URL).trim().replace(/\/+$/, '').replace(/\/message$/i, '');
    const token = String(config.GOTIFY_APP_TOKEN).trim();
    const url = `${base}/message`;

    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // 通过请求头传 token，避免出现在 URL 查询串和代理/错误日志中
          'X-Gotify-Key': token
        },
        body: JSON.stringify({
          title: payload.title || '通知',
          message: stripMarkdown(payload.content) || '',
          priority: 5
        })
      });
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        return fail('gotify', `HTTP ${r.status}`, text);
      }
      return ok('gotify');
    } catch (err) {
      return fail('gotify', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return gotifyChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条 Gotify 测试通知。' },
      config
    );
  }
};

/** @deprecated 旧版兼容函数 */
export async function sendGotifyNotification(title, content, config) {
  const r = await gotifyChannel.send({ title, content }, config);
  if (!r.success) console.error('[Gotify]', r.error);
  return r.success;
}
