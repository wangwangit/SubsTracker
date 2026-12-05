// @ts-check
/**
 * PushPlus 通知渠道
 */
import { ok, fail, errorMessage, fetchWithTimeout, redactSecrets } from './channel.js';

/** @type {import('./channel.js').Channel} */
export const pushplusChannel = {
  name: 'pushplus',

  validateConfig(config) {
    if (!config.PUSHPLUS_TOKEN || !String(config.PUSHPLUS_TOKEN).trim()) {
      return { ok: false, error: '缺少 PUSHPLUS_TOKEN' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = pushplusChannel.validateConfig(config);
    if (!v.ok) return fail('pushplus', v.error || '配置无效');

    /** @type {Record<string, any>} */
    const body = {
      token: String(config.PUSHPLUS_TOKEN).trim(),
      title: payload.title || '订阅提醒',
      content: `## ${payload.title || '订阅提醒'}\n\n${payload.content || ''}`,
      template: 'markdown'
    };
    if (config.PUSHPLUS_TOPIC && String(config.PUSHPLUS_TOPIC).trim()) {
      body.topic = String(config.PUSHPLUS_TOPIC).trim();
    }
    if (config.PUSHPLUS_CHANNEL && String(config.PUSHPLUS_CHANNEL).trim()) {
      body.channel = String(config.PUSHPLUS_CHANNEL).trim();
    }

    try {
      const r = await fetchWithTimeout('https://www.pushplus.plus/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const result = await r.json().catch(() => ({}));
      return r.ok && result && result.code === 200
        ? ok('pushplus', result)
        : fail(
            'pushplus',
            `PushPlus 返回 HTTP ${r.status ?? '?'} code=${result?.code ?? '未知'} ${result?.msg || ''}`.trim(),
            result
          );
    } catch (err) {
      return fail('pushplus', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return pushplusChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条 PushPlus 测试通知。' },
      config
    );
  }
};

/** @deprecated 旧版兼容函数 */
export async function sendPushPlusNotification(title, content, config) {
  const r = await pushplusChannel.send({ title, content }, config);
  if (!r.success) console.error('[PushPlus]', r.error);
  return r.success;
}
