import { getConfig, setConfig } from '../../data/config.js';
import { generateJWT } from '../../core/auth.js';
import { isValidTimezone } from '../../core/time.js';
import { CURRENCY_SYMBOLS } from '../../core/currency-format.js';
import { buildAuthCookie } from './auth.js';
import { generateRandomSecret, parseJsonObject, sanitizeNotificationHours } from '../utils.js';

// 这些字段可能包含 token/密钥，绝不下发到浏览器
const SECRET_FIELDS = [
  'TG_BOT_TOKEN',
  'NOTIFYX_API_KEY',
  'WEBHOOK_URL',
  'WEBHOOK_HEADERS',
  'WECHATBOT_WEBHOOK',
  'RESEND_API_KEY',
  'BARK_DEVICE_KEY',
  'THIRD_PARTY_API_TOKEN',
  'CALENDAR_TOKEN',
  'GOTIFY_APP_TOKEN',
  'SERVERCHAN_SENDKEY',
  'PUSHPLUS_TOKEN',
  'NTFY_TOKEN',
  'MEOWPUSH_KEY',
  'WPUSH_APIKEY'
];

function isConfiguredSecret(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildSafeConfig(config) {
  const { JWT_SECRET, ADMIN_PASSWORD, ...safeConfig } = config;
  const response = {
    ...safeConfig,
    IS_DEFAULT_PASSWORD: ADMIN_PASSWORD === 'password'
  };

  // 对每个敏感字段：返回空字符串 + 一个 *_CONFIGURED 标记
  SECRET_FIELDS.forEach((key) => {
    response[`${key}_CONFIGURED`] = isConfiguredSecret(safeConfig[key]);
    response[key] = '';
  });

  return response;
}

function normalizeClearSecretFields(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim());
  }
  if (typeof value === 'string') {
    return value.split(/[,，\s]+/).map(v => v.trim()).filter(Boolean);
  }
  return [];
}

function mergeSecretField(existingConfig, newConfig, key, clearSecretFields = []) {
  // 显式清空优先级最高
  if (clearSecretFields.includes(key)) return '';

  const incoming = newConfig?.[key];
  if (typeof incoming !== 'string') return existingConfig?.[key] || '';

  const trimmed = incoming.trim();

  // 兼容旧前端：曾用 "********" 作为占位符，表示不修改
  if (trimmed === '********') return existingConfig?.[key] || '';

  // 安全默认：空字符串不再代表清空（避免前端未回显导致误清空）
  if (!trimmed) return existingConfig?.[key] || '';

  return trimmed;
}

function pickString(incoming, existing, key, fallback = '') {
  if (incoming[key] === undefined) {
    return existing[key] !== undefined ? existing[key] : fallback;
  }
  if (incoming[key] === null) return fallback;
  return String(incoming[key]).trim();
}

function pickRawString(incoming, existing, key, fallback = '') {
  if (incoming[key] === undefined) {
    return existing[key] !== undefined ? existing[key] : fallback;
  }
  if (incoming[key] === null) return fallback;
  return String(incoming[key]);
}

async function handleGetConfig(env) {
  const config = await getConfig(env);
  return new Response(
    JSON.stringify(buildSafeConfig(config)),
    { headers: { 'Content-Type': 'application/json' } }
  );
}

async function handleUpdateConfig(request, env) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ success: false, message: '请求体不是合法 JSON 对象' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const config = await getConfig(env);
    const newConfig = parsed.data;
    const clearSecretFields = normalizeClearSecretFields(newConfig.CLEAR_SECRET_FIELDS);

    // 校验时区
    let nextTimezone = config.TIMEZONE || 'UTC';
    if (newConfig.TIMEZONE !== undefined) {
      const candidateTz = typeof newConfig.TIMEZONE === 'string' ? newConfig.TIMEZONE.trim() : '';
      if (!candidateTz || !isValidTimezone(candidateTz)) {
        return new Response(
          JSON.stringify({ success: false, message: '无效的时区设置: ' + candidateTz }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      nextTimezone = candidateTz;
    }

    // 校验管理员用户名
    let nextUsername = config.ADMIN_USERNAME;
    if (newConfig.ADMIN_USERNAME !== undefined) {
      const candidateUser = typeof newConfig.ADMIN_USERNAME === 'string' ? newConfig.ADMIN_USERNAME.trim() : '';
      if (candidateUser) {
        nextUsername = candidateUser;
      }
    }

    // 校验支付历史条数上限（空串/null 不误重置为 10）
    let paymentHistoryLimit = config.PAYMENT_HISTORY_LIMIT || 100;
    if (newConfig.PAYMENT_HISTORY_LIMIT !== undefined && newConfig.PAYMENT_HISTORY_LIMIT !== '' && newConfig.PAYMENT_HISTORY_LIMIT !== null) {
      const rawLimit = Number(newConfig.PAYMENT_HISTORY_LIMIT);
      if (Number.isFinite(rawLimit)) {
        paymentHistoryLimit = Math.min(1000, Math.max(10, Math.floor(rawLimit)));
      }
    }

    const barkServerRaw = pickString(newConfig, config, 'BARK_SERVER', 'https://api.day.app');
    const ntfyServerRaw = pickString(newConfig, config, 'NTFY_SERVER', 'https://ntfy.sh');

    const candidateCurrency = pickString(newConfig, config, 'DISPLAY_CURRENCY', 'CNY').toUpperCase();
    const displayCurrency = Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, candidateCurrency)
      ? candidateCurrency
      : (Object.prototype.hasOwnProperty.call(CURRENCY_SYMBOLS, String(config.DISPLAY_CURRENCY || 'CNY').toUpperCase())
          ? String(config.DISPLAY_CURRENCY || 'CNY').toUpperCase()
          : 'CNY');

    const updatedConfig = {
      ...config,
      ADMIN_USERNAME: nextUsername,
      THEME_MODE: pickString(newConfig, config, 'THEME_MODE', 'system') || 'system',
      DISPLAY_CURRENCY: displayCurrency,

      TG_BOT_TOKEN: mergeSecretField(config, newConfig, 'TG_BOT_TOKEN', clearSecretFields),
      TG_CHAT_ID: pickString(newConfig, config, 'TG_CHAT_ID', ''),
      TG_TOPIC_ID: pickString(newConfig, config, 'TG_TOPIC_ID', ''),

      NOTIFYX_API_KEY: mergeSecretField(config, newConfig, 'NOTIFYX_API_KEY', clearSecretFields),

      WEBHOOK_URL: mergeSecretField(config, newConfig, 'WEBHOOK_URL', clearSecretFields),
      WEBHOOK_METHOD: (pickString(newConfig, config, 'WEBHOOK_METHOD', 'POST') || 'POST').toUpperCase(),
      WEBHOOK_HEADERS: mergeSecretField(config, newConfig, 'WEBHOOK_HEADERS', clearSecretFields),
      WEBHOOK_TEMPLATE: pickRawString(newConfig, config, 'WEBHOOK_TEMPLATE', ''),

      SHOW_LUNAR: newConfig.SHOW_LUNAR !== undefined ? newConfig.SHOW_LUNAR === true : config.SHOW_LUNAR === true,

      WECHATBOT_WEBHOOK: mergeSecretField(config, newConfig, 'WECHATBOT_WEBHOOK', clearSecretFields),
      WECHATBOT_MSG_TYPE: pickString(newConfig, config, 'WECHATBOT_MSG_TYPE', 'text') || 'text',
      WECHATBOT_AT_MOBILES: pickString(newConfig, config, 'WECHATBOT_AT_MOBILES', ''),
      WECHATBOT_AT_ALL: newConfig.WECHATBOT_AT_ALL !== undefined
        ? String(newConfig.WECHATBOT_AT_ALL === true || newConfig.WECHATBOT_AT_ALL === 'true')
        : (config.WECHATBOT_AT_ALL || 'false'),

      RESEND_API_KEY: mergeSecretField(config, newConfig, 'RESEND_API_KEY', clearSecretFields),
      EMAIL_FROM: pickString(newConfig, config, 'EMAIL_FROM', ''),
      EMAIL_FROM_NAME: pickString(newConfig, config, 'EMAIL_FROM_NAME', ''),
      EMAIL_TO: pickString(newConfig, config, 'EMAIL_TO', ''),

      BARK_DEVICE_KEY: mergeSecretField(config, newConfig, 'BARK_DEVICE_KEY', clearSecretFields),
      BARK_SERVER: barkServerRaw || 'https://api.day.app',
      BARK_IS_ARCHIVE: newConfig.BARK_IS_ARCHIVE !== undefined
        ? String(newConfig.BARK_IS_ARCHIVE === true || newConfig.BARK_IS_ARCHIVE === 'true')
        : (config.BARK_IS_ARCHIVE || 'false'),

      GOTIFY_SERVER_URL: pickString(newConfig, config, 'GOTIFY_SERVER_URL', ''),
      GOTIFY_APP_TOKEN: mergeSecretField(config, newConfig, 'GOTIFY_APP_TOKEN', clearSecretFields),

      SERVERCHAN_SENDKEY: mergeSecretField(config, newConfig, 'SERVERCHAN_SENDKEY', clearSecretFields),

      PUSHPLUS_TOKEN: mergeSecretField(config, newConfig, 'PUSHPLUS_TOKEN', clearSecretFields),
      PUSHPLUS_TOPIC: pickString(newConfig, config, 'PUSHPLUS_TOPIC', ''),
      PUSHPLUS_CHANNEL: pickString(newConfig, config, 'PUSHPLUS_CHANNEL', ''),

      NTFY_SERVER: ntfyServerRaw || 'https://ntfy.sh',
      NTFY_TOPIC: pickString(newConfig, config, 'NTFY_TOPIC', ''),
      NTFY_TOKEN: mergeSecretField(config, newConfig, 'NTFY_TOKEN', clearSecretFields),

      MEOWPUSH_KEY: mergeSecretField(config, newConfig, 'MEOWPUSH_KEY', clearSecretFields),
      WPUSH_APIKEY: mergeSecretField(config, newConfig, 'WPUSH_APIKEY', clearSecretFields),
      WPUSH_CHANNEL: pickString(newConfig, config, 'WPUSH_CHANNEL', ''),
      WPUSH_TOPIC_CODE: pickString(newConfig, config, 'WPUSH_TOPIC_CODE', ''),

      ENABLED_NOTIFIERS: Array.isArray(newConfig.ENABLED_NOTIFIERS)
        ? [...new Set(newConfig.ENABLED_NOTIFIERS.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
        : (config.ENABLED_NOTIFIERS || ['notifyx']),
      TIMEZONE: nextTimezone,

      THIRD_PARTY_API_TOKEN: mergeSecretField(config, newConfig, 'THIRD_PARTY_API_TOKEN', clearSecretFields),
      CALENDAR_TOKEN: mergeSecretField(config, newConfig, 'CALENDAR_TOKEN', clearSecretFields),

      DEBUG_LOGS: newConfig.DEBUG_LOGS !== undefined ? newConfig.DEBUG_LOGS === true : config.DEBUG_LOGS === true,
      PAYMENT_HISTORY_LIMIT: paymentHistoryLimit
    };

    if (newConfig.NOTIFICATION_HOURS !== undefined) {
      updatedConfig.NOTIFICATION_HOURS = sanitizeNotificationHours(newConfig.NOTIFICATION_HOURS);
    } else if (!Array.isArray(updatedConfig.NOTIFICATION_HOURS)) {
      updatedConfig.NOTIFICATION_HOURS = [];
    }

    let credentialsChanged = nextUsername !== config.ADMIN_USERNAME;
    if (typeof newConfig.ADMIN_PASSWORD === 'string' && newConfig.ADMIN_PASSWORD.trim().length > 0) {
      const nextPassword = newConfig.ADMIN_PASSWORD.trim();
      if (nextPassword !== config.ADMIN_PASSWORD) {
        updatedConfig.ADMIN_PASSWORD = nextPassword;
        credentialsChanged = true;
      }
    }

    if (!updatedConfig.JWT_SECRET || updatedConfig.JWT_SECRET === 'your-secret-key' || credentialsChanged) {
      updatedConfig.JWT_SECRET = generateRandomSecret();
      console.log('[安全] 生成新的JWT密钥');
    }

    await setConfig(env, updatedConfig);

    const headers = { 'Content-Type': 'application/json' };
    if (credentialsChanged) {
      // 修改用户名或密码后轮换 JWT_SECRET，同时为当前会话签发新 Cookie，既作废旧会话又不踢出本人
      const freshToken = await generateJWT(updatedConfig.ADMIN_USERNAME, updatedConfig.JWT_SECRET);
      headers['Set-Cookie'] = buildAuthCookie(freshToken);
    }

    return new Response(
      JSON.stringify({ success: true }),
      { headers }
    );
  } catch (error) {
    console.error('配置保存错误:', error);
    return new Response(
      JSON.stringify({ success: false, message: '更新配置失败: ' + error.message }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { SECRET_FIELDS, handleGetConfig, handleUpdateConfig };
