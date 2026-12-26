// @ts-check
import { ok, fail, fetchWithTimeout } from './channel.js';

/** @param {any} result */
function accepted(result) {
  return result?.code === 1000 && (result.success === undefined || result.success === true);
}

/**
 * 只发送固定提示。接口响应及异常可能回显令牌或收件人信息，不写入通知日志。
 * @param {any} config
 * @param {string} content
 */
async function push(config, content) {
  const validation = wxpusherChannel.validateConfig(config);
  if (!validation.ok) return fail('wxpusher', validation.error);

  try {
    const response = await fetchWithTimeout('https://wxpusher.zjiecode.com/api/send/message/simple-push', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spt: config.WXPUSHER_SPT.trim(), content, contentType: 1 })
    });
    if (response.status !== 200) return fail('wxpusher', `WxPusher 返回 HTTP ${response.status}`);

    const result = await response.json();
    if (!accepted(result)) return fail('wxpusher', 'WxPusher 未受理请求，请检查 SPT');
    const data = result.data;
    if (!Array.isArray(data) || data.length !== 1 || !accepted(data[0])) {
      return fail('wxpusher', 'WxPusher 未确认单个收件人的发送结果');
    }
    return ok('wxpusher');
  } catch {
    return fail('wxpusher', 'WxPusher 请求失败或响应格式异常');
  }
}

/** @type {import('./channel.js').Channel} */
export const wxpusherChannel = {
  name: 'wxpusher',

  validateConfig(config) {
    const spt = config?.WXPUSHER_SPT;
    return typeof spt === 'string' && /^SPT_[A-Za-z0-9_-]+$/.test(spt.trim())
      ? { ok: true }
      : { ok: false, error: '请填写一个以 SPT_ 开头的 WxPusher 个人推送令牌' };
  },

  async send(payload, config) {
    const scheduled = Number.isFinite(payload.metadata?.daysRemaining);
    return push(config, scheduled
      ? '有订阅到期或续费提醒，请打开 SubsTracker 查看。'
      : 'SubsTracker 收到一条通知，请查看来源系统。');
  },

  async test(config) {
    return push(config, '这是来自 SubsTracker 的 WxPusher 测试通知。');
  }
};
