// @ts-check
// https://docs.meowpush.com/zh/api/#send-notifications
import { ok, fail, fetchWithTimeout, stripMarkdown } from './channel.js';

/** @type {import('./channel.js').Channel} */
export const meowpushChannel = {
  name: 'meowpush',

  validateConfig(config) {
    const key = config?.MEOWPUSH_KEY;
    return typeof key === 'string' && key.trim().startsWith('mp')
      ? { ok: true }
      : { ok: false, error: '请填写以 mp 开头的喵Push 推送密钥' };
  },

  async send(payload, config) {
    const validation = meowpushChannel.validateConfig(config);
    if (!validation.ok) return fail('meowpush', validation.error);

    const title = Array.from(payload.title?.trim() || '订阅提醒').slice(0, 256).join('');
    const body = Array.from(stripMarkdown(payload.content).trim() || title).slice(0, 4000).join('');
    try {
      const response = await fetchWithTimeout('https://send.meowpush.com/', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: config.MEOWPUSH_KEY.trim(), title, body })
      });
      if (!response.ok) return fail('meowpush', `喵Push 返回 HTTP ${response.status}`);

      // results 包含应用和设备密钥，日志只保留经过校验的受理、失败数。
      const { accepted, failed } = await response.json().catch(() => null) || {};
      if (!Number.isSafeInteger(accepted) || accepted < 0 || !Number.isSafeInteger(failed) || failed < 0) {
        return fail('meowpush', '喵Push 响应格式无效');
      }
      return accepted > 0 && failed === 0
        ? ok('meowpush', { accepted, failed })
        : fail('meowpush', `喵Push 受理 ${accepted}，失败 ${failed}`, { accepted, failed });
    } catch {
      return fail('meowpush', '喵Push 请求失败或超时');
    }
  },

  async test(config) {
    return meowpushChannel.send({ title: '订阅管理 - 测试通知', content: '这是一条喵Push 测试通知。' }, config);
  }
};
