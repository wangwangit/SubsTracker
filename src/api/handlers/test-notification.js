// @ts-check
import { getConfig } from '../../data/config.js';
import { formatTimeInTimezone } from '../../core/time.js';
import { parseJsonObject } from '../utils.js';
import { ALL_CHANNELS } from '../../services/notify/dispatch.js';
import { redactSecrets } from '../../services/notify/channel.js';

const CHANNEL_LABELS = {
  telegram: 'Telegram 通知',
  notifyx: 'NotifyX 通知',
  webhook: 'Webhook 通知',
  wechatbot: '企业微信机器人通知',
  email: '邮件通知',
  bark: 'Bark 通知',
  gotify: 'Gotify 通知',
  serverchan: 'Server酱通知',
  pushplus: 'PushPlus 通知',
  ntfy: 'ntfy 通知',
  wpush: 'WPUSH 通知',
  wxpusher: 'WxPusher 通知'
};

/**
 * 若请求体把目标 URL 改到了与已保存地址不同的 origin，则禁止继承已保存的敏感凭据，
 * 防止把已保存的 Token / Headers 发送到第三方测试地址。
 *
 * @param {unknown} candidateUrl
 * @param {unknown} savedUrl
 * @param {string} [defaultUrl='']
 * @returns {boolean}
 */
function isDifferentOrigin(candidateUrl, savedUrl, defaultUrl = '') {
  const candidate = typeof candidateUrl === 'string' ? candidateUrl.trim() : '';
  if (!candidate) return false;
  const baseline =
    typeof savedUrl === 'string' && savedUrl.trim() ? savedUrl.trim() : defaultUrl;
  if (!baseline) return true;
  try {
    return new URL(candidate).origin !== new URL(baseline).origin;
  } catch {
    return true;
  }
}

/**
 * 敏感字段：表单输入了非空值则使用新值，否则在允许继承时沿用已保存值。
 * @param {unknown} bodyVal
 * @param {string} configVal
 * @param {boolean} [allowFallback=true]
 */
function pickSecret(bodyVal, configVal, allowFallback = true) {
  if (typeof bodyVal === 'string' && bodyVal.trim().length > 0) {
    return bodyVal.trim();
  }
  return allowFallback ? configVal : '';
}

/**
 * 非敏感可选字段：表单显式传了字符串（哪怕为空串）则覆盖，未传则沿用已保存值。
 * @param {unknown} bodyVal
 * @param {string} configVal
 */
function pickOptionalText(bodyVal, configVal) {
  return typeof bodyVal === 'string' ? bodyVal.trim() : configVal;
}

/**
 * 非敏感必填/URL 字段：表单传了非空字符串则使用新值，否则沿用已保存值。
 * @param {unknown} bodyVal
 * @param {string} configVal
 */
function pickNonEmptyText(bodyVal, configVal) {
  return typeof bodyVal === 'string' && bodyVal.trim().length > 0 ? bodyVal.trim() : configVal;
}

/**
 * 布尔/字符串开关字段。
 * @param {unknown} bodyVal
 * @param {any} configVal
 */
function pickBoolFlag(bodyVal, configVal) {
  if (typeof bodyVal === 'boolean') return bodyVal ? 'true' : 'false';
  if (typeof bodyVal === 'string' && bodyVal.trim().length > 0) return bodyVal.trim();
  return configVal;
}

async function handleTestNotification(request, env) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ success: false, message: '请求体不是合法 JSON 对象' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const body = parsed.data;

    const type = typeof body.type === 'string' ? body.type.trim() : '';
    if (!type) {
      return new Response(
        JSON.stringify({ success: false, message: '缺少测试类型参数 type' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const channel = ALL_CHANNELS[type];
    if (!channel) {
      return new Response(
        JSON.stringify({ success: false, message: '不支持的测试类型: ' + type }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'UTC';
    const sentAt = `${formatTimeInTimezone(new Date(), timezone, 'datetime')} (${timezone})`;
    const label = CHANNEL_LABELS[type] || type;

    /** @type {any} */
    let testConfig = { ...config };
    let title = '测试通知';
    let content = `这是一条测试通知，用于验证${label}功能是否正常工作。\n\n发送时间: ${sentAt}`;

    if (type === 'telegram') {
      testConfig = {
        ...config,
        TG_BOT_TOKEN: pickSecret(body.TG_BOT_TOKEN, config.TG_BOT_TOKEN),
        TG_CHAT_ID: pickNonEmptyText(body.TG_CHAT_ID, config.TG_CHAT_ID),
        TG_TOPIC_ID: pickOptionalText(body.TG_TOPIC_ID, config.TG_TOPIC_ID)
      };
    } else if (type === 'notifyx') {
      testConfig = {
        ...config,
        NOTIFYX_API_KEY: pickSecret(body.NOTIFYX_API_KEY, config.NOTIFYX_API_KEY)
      };
    } else if (type === 'webhook') {
      const originChanged = isDifferentOrigin(body.WEBHOOK_URL, config.WEBHOOK_URL);
      testConfig = {
        ...config,
        WEBHOOK_URL: pickNonEmptyText(body.WEBHOOK_URL, config.WEBHOOK_URL),
        WEBHOOK_METHOD: pickNonEmptyText(body.WEBHOOK_METHOD, config.WEBHOOK_METHOD),
        WEBHOOK_HEADERS: pickSecret(body.WEBHOOK_HEADERS, config.WEBHOOK_HEADERS, !originChanged),
        WEBHOOK_TEMPLATE: pickOptionalText(body.WEBHOOK_TEMPLATE, config.WEBHOOK_TEMPLATE)
      };
    } else if (type === 'wechatbot') {
      testConfig = {
        ...config,
        WECHATBOT_WEBHOOK: pickSecret(body.WECHATBOT_WEBHOOK, config.WECHATBOT_WEBHOOK),
        WECHATBOT_MSG_TYPE: pickNonEmptyText(body.WECHATBOT_MSG_TYPE, config.WECHATBOT_MSG_TYPE),
        WECHATBOT_AT_MOBILES: pickOptionalText(body.WECHATBOT_AT_MOBILES, config.WECHATBOT_AT_MOBILES),
        WECHATBOT_AT_ALL: pickBoolFlag(body.WECHATBOT_AT_ALL, config.WECHATBOT_AT_ALL)
      };
    } else if (type === 'email') {
      testConfig = {
        ...config,
        RESEND_API_KEY: pickSecret(body.RESEND_API_KEY, config.RESEND_API_KEY),
        EMAIL_FROM: pickNonEmptyText(body.EMAIL_FROM, config.EMAIL_FROM),
        EMAIL_FROM_NAME: pickOptionalText(body.EMAIL_FROM_NAME, config.EMAIL_FROM_NAME),
        EMAIL_TO: pickNonEmptyText(body.EMAIL_TO, config.EMAIL_TO)
      };
    } else if (type === 'bark') {
      const originChanged = isDifferentOrigin(
        body.BARK_SERVER,
        config.BARK_SERVER,
        'https://api.day.app'
      );
      testConfig = {
        ...config,
        BARK_SERVER: pickNonEmptyText(body.BARK_SERVER, config.BARK_SERVER),
        BARK_DEVICE_KEY: pickSecret(body.BARK_DEVICE_KEY, config.BARK_DEVICE_KEY, !originChanged),
        BARK_IS_ARCHIVE: pickBoolFlag(body.BARK_IS_ARCHIVE, config.BARK_IS_ARCHIVE)
      };
    } else if (type === 'gotify') {
      const originChanged = isDifferentOrigin(body.GOTIFY_SERVER_URL, config.GOTIFY_SERVER_URL);
      testConfig = {
        ...config,
        GOTIFY_SERVER_URL: pickNonEmptyText(body.GOTIFY_SERVER_URL, config.GOTIFY_SERVER_URL),
        GOTIFY_APP_TOKEN: pickSecret(body.GOTIFY_APP_TOKEN, config.GOTIFY_APP_TOKEN, !originChanged)
      };
    } else if (type === 'serverchan') {
      testConfig = {
        ...config,
        SERVERCHAN_SENDKEY: pickSecret(body.SERVERCHAN_SENDKEY, config.SERVERCHAN_SENDKEY)
      };
    } else if (type === 'pushplus') {
      testConfig = {
        ...config,
        PUSHPLUS_TOKEN: pickSecret(body.PUSHPLUS_TOKEN, config.PUSHPLUS_TOKEN),
        PUSHPLUS_TOPIC: pickOptionalText(body.PUSHPLUS_TOPIC, config.PUSHPLUS_TOPIC),
        PUSHPLUS_CHANNEL: pickOptionalText(body.PUSHPLUS_CHANNEL, config.PUSHPLUS_CHANNEL)
      };
    } else if (type === 'ntfy') {
      const originChanged = isDifferentOrigin(
        body.NTFY_SERVER,
        config.NTFY_SERVER,
        'https://ntfy.sh'
      );
      testConfig = {
        ...config,
        NTFY_SERVER: pickNonEmptyText(body.NTFY_SERVER, config.NTFY_SERVER),
        NTFY_TOPIC: pickNonEmptyText(body.NTFY_TOPIC, config.NTFY_TOPIC),
        NTFY_TOKEN: pickSecret(body.NTFY_TOKEN, config.NTFY_TOKEN, !originChanged)
      };
    } else if (type === 'wpush') {
      testConfig = {
        ...config,
        WPUSH_APIKEY: pickSecret(body.WPUSH_APIKEY, config.WPUSH_APIKEY),
        WPUSH_CHANNEL: pickOptionalText(body.WPUSH_CHANNEL, config.WPUSH_CHANNEL),
        WPUSH_TOPIC_CODE: pickOptionalText(body.WPUSH_TOPIC_CODE, config.WPUSH_TOPIC_CODE)
      };
    } else if (type === 'wxpusher') {
      const spt = body.WXPUSHER_SPT;
      testConfig = {
        ...config,
        WXPUSHER_SPT: pickSecret(spt, config.WXPUSHER_SPT, spt === undefined || typeof spt === 'string')
      };
    }

    const result = type === 'wxpusher'
      ? await channel.test(testConfig)
      : await channel.send({ title, content }, testConfig);
    const success = !!result.success;
    const safeError = result.error ? redactSecrets(result.error, testConfig) : '请检查配置';
    const message = success ? `${label}发送成功` : `${label}发送失败: ${safeError}`;

    return new Response(
      JSON.stringify({ success, message }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('测试通知失败:', error);
    return new Response(
      JSON.stringify({
        success: false,
        message: '测试通知失败: ' + (error && error.message ? error.message : String(error))
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { handleTestNotification };
