// @ts-check
/**
 * Bark 通知渠道（iOS）
 *
 * 支持两种 URL 模式：
 *   1. 标准：BARK_SERVER + BARK_DEVICE_KEY → POST {server}/push
 *   2. 自定义：BARK_SERVER 路径不为 / → POST {server}（已含 key 的完整 URL）
 */
import {
  ok,
  fail,
  errorMessage,
  stripMarkdown,
  utf8ToBase64,
  fetchWithTimeout,
  redactSecrets
} from './channel.js';

/** @type {import('./channel.js').Channel} */
export const barkChannel = {
  name: 'bark',

  validateConfig(config) {
    const deviceKey = config && config.BARK_DEVICE_KEY ? String(config.BARK_DEVICE_KEY).trim() : '';
    const serverRaw = config && config.BARK_SERVER ? String(config.BARK_SERVER).trim() : '';
    if (!deviceKey) {
      if (!serverRaw) {
        return { ok: false, error: '缺少 BARK_DEVICE_KEY 或自定义 BARK_SERVER' };
      }
      try {
        const parsed = new URL(serverRaw);
        if (!parsed.pathname || parsed.pathname === '/') {
          return { ok: false, error: '标准 Bark API 缺少 BARK_DEVICE_KEY' };
        }
      } catch {
        return { ok: false, error: 'BARK_SERVER 不是合法 URL' };
      }
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = barkChannel.validateConfig(config);
    if (!v.ok) return fail('bark', v.error || '配置无效');

    const deviceKey = config.BARK_DEVICE_KEY ? String(config.BARK_DEVICE_KEY).trim() : '';
    const serverRaw = config.BARK_SERVER ? String(config.BARK_SERVER).trim() : '';
    const serverUrl = (serverRaw || 'https://api.day.app').replace(/\/+$/, '');

    let url;
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    /** @type {Record<string, any>} */
    let body;
    try {
      const parsed = new URL(serverUrl);
      const isCustomUrl = !deviceKey && Boolean(parsed.pathname && parsed.pathname !== '/');

      // Extract Basic Auth credentials if present (UTF-8 safe Base64)
      if (parsed.username) {
        const credentials = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password || '')}`;
        headers['Authorization'] = `Basic ${utf8ToBase64(credentials)}`;
        parsed.username = '';
        parsed.password = '';
      }

      if (isCustomUrl) {
        url = parsed.href.replace(/\/+$/, '');
        body = { title: payload.title, body: stripMarkdown(payload.content) };
      } else {
        if (!deviceKey) return fail('bark', '标准 Bark API 缺少 BARK_DEVICE_KEY');
        url = `${parsed.href.replace(/\/+$/, '')}/push`;
        body = {
          title: payload.title,
          body: stripMarkdown(payload.content),
          device_key: deviceKey
        };
      }
    } catch {
      // 绝不把原始 BARK_SERVER 写入错误日志（可能含 Basic Auth 密码或自定义 key）
      return fail('bark', 'BARK_SERVER 不是合法 URL');
    }

    if (config.BARK_IS_ARCHIVE === 'true' || config.BARK_IS_ARCHIVE === true) {
      body.isArchive = 1;
    }

    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });
      const result = await r.json().catch(() => ({}));
      const okFlag = r.ok && result && result.code === 200;
      return okFlag
        ? ok('bark', result)
        : fail(
            'bark',
            `Bark 返回 HTTP ${r.status ?? '?'}，code=${result?.code ?? '未知'}${result?.message ? ` ${result.message}` : ''}`,
            result
          );
    } catch (err) {
      return fail('bark', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return barkChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条 Bark 测试通知。' },
      config
    );
  }
};

/** @deprecated 旧版兼容函数 */
export async function sendBarkNotification(title, content, config) {
  const r = await barkChannel.send({ title, content }, config);
  if (!r.success) console.error('[Bark]', r.error);
  return r.success;
}
