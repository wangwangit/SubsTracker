import { getConfig, setConfig } from '../../data/config.js';
import { SECRET_FIELDS } from '../../data/secret-fields.js';
import { generateRandomSecret, sanitizeNotificationHours } from '../utils.js';

function isConfiguredSecret(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 读取字符串字段（缺省时回退旧值）
 * @param {any} incoming
 * @param {string} key
 * @param {string} [fallback]
 */
function pickString(incoming, key, fallback = '') {
  if (!incoming || !(key in incoming) || incoming[key] == null) return fallback;
  return String(incoming[key]).trim();
}

/**
 * 读取布尔字段（缺省时回退旧值）
 * @param {any} incoming
 * @param {string} key
 * @param {boolean} [fallback]
 */
function pickBoolean(incoming, key, fallback = false) {
  if (!incoming || !(key in incoming) || incoming[key] == null) return fallback === true;
  const value = incoming[key];
  return value === true || value === 'true' || value === '1';
}

/**
 * 读取整数并收敛到区间
 * @param {any} incoming
 * @param {string} key
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function pickInt(incoming, key, fallback, min, max) {
  const value = Number(incoming && key in incoming ? incoming[key] : fallback);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * 云端备份目录/前缀：去掉首尾斜杠，拒绝 ..
 * @param {any} value
 * @param {string} fallback
 */
function sanitizeBackupPath(value, fallback) {
  const raw = String(value == null ? fallback : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!raw || raw.split('/').some((part) => part === '..')) return fallback;
  return raw;
}

function buildSafeConfig(config) {
  const { JWT_SECRET, ADMIN_PASSWORD, ...safeConfig } = config;
  const response = { ...safeConfig };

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

async function handleGetConfig(env) {
  const config = await getConfig(env);
  return new Response(
    JSON.stringify(buildSafeConfig(config)),
    { headers: { 'Content-Type': 'application/json' } }
  );
}

async function handleUpdateConfig(request, env) {
  try {
    const config = await getConfig(env);
    const newConfig = await request.json();
    const clearSecretFields = normalizeClearSecretFields(newConfig?.CLEAR_SECRET_FIELDS);

    const updatedConfig = {
      ...config,
      ADMIN_USERNAME: newConfig.ADMIN_USERNAME || config.ADMIN_USERNAME,
      THEME_MODE: newConfig.THEME_MODE || 'system',

      TG_BOT_TOKEN: mergeSecretField(config, newConfig, 'TG_BOT_TOKEN', clearSecretFields),
      TG_CHAT_ID: newConfig.TG_CHAT_ID || '',
      TG_TOPIC_ID: (newConfig.TG_TOPIC_ID != null ? String(newConfig.TG_TOPIC_ID) : '').trim(),

      NOTIFYX_API_KEY: mergeSecretField(config, newConfig, 'NOTIFYX_API_KEY', clearSecretFields),

      WEBHOOK_URL: mergeSecretField(config, newConfig, 'WEBHOOK_URL', clearSecretFields),
      WEBHOOK_METHOD: newConfig.WEBHOOK_METHOD || 'POST',
      WEBHOOK_HEADERS: mergeSecretField(config, newConfig, 'WEBHOOK_HEADERS', clearSecretFields),
      WEBHOOK_TEMPLATE: newConfig.WEBHOOK_TEMPLATE || '',

      SHOW_LUNAR: newConfig.SHOW_LUNAR === true,

      WECHATBOT_WEBHOOK: mergeSecretField(config, newConfig, 'WECHATBOT_WEBHOOK', clearSecretFields),
      WECHATBOT_MSG_TYPE: newConfig.WECHATBOT_MSG_TYPE || 'text',
      WECHATBOT_AT_MOBILES: newConfig.WECHATBOT_AT_MOBILES || '',
      WECHATBOT_AT_ALL: newConfig.WECHATBOT_AT_ALL || 'false',

      RESEND_API_KEY: mergeSecretField(config, newConfig, 'RESEND_API_KEY', clearSecretFields),
      EMAIL_FROM: newConfig.EMAIL_FROM || '',
      EMAIL_FROM_NAME: newConfig.EMAIL_FROM_NAME || '',
      EMAIL_TO: newConfig.EMAIL_TO || '',

      BARK_DEVICE_KEY: mergeSecretField(config, newConfig, 'BARK_DEVICE_KEY', clearSecretFields),
      BARK_SERVER: newConfig.BARK_SERVER || 'https://api.day.app',
      BARK_IS_ARCHIVE: newConfig.BARK_IS_ARCHIVE || 'false',

      GOTIFY_SERVER_URL: (newConfig.GOTIFY_SERVER_URL || '').trim(),
      GOTIFY_APP_TOKEN: mergeSecretField(config, newConfig, 'GOTIFY_APP_TOKEN', clearSecretFields),

      SERVERCHAN_SENDKEY: mergeSecretField(config, newConfig, 'SERVERCHAN_SENDKEY', clearSecretFields),

      PUSHPLUS_TOKEN: mergeSecretField(config, newConfig, 'PUSHPLUS_TOKEN', clearSecretFields),
      PUSHPLUS_TOPIC: (newConfig.PUSHPLUS_TOPIC || '').trim(),
      PUSHPLUS_CHANNEL: (newConfig.PUSHPLUS_CHANNEL || '').trim(),

      NTFY_SERVER: (newConfig.NTFY_SERVER || 'https://ntfy.sh').trim() || 'https://ntfy.sh',
      NTFY_TOPIC: (newConfig.NTFY_TOPIC || '').trim(),
      NTFY_TOKEN: mergeSecretField(config, newConfig, 'NTFY_TOKEN', clearSecretFields),

      WPUSH_APIKEY: mergeSecretField(config, newConfig, 'WPUSH_APIKEY', clearSecretFields),
      WPUSH_CHANNEL: (newConfig.WPUSH_CHANNEL || '').trim(),
      WPUSH_TOPIC_CODE: (newConfig.WPUSH_TOPIC_CODE || '').trim(),

      ENABLED_NOTIFIERS: newConfig.ENABLED_NOTIFIERS || ['notifyx'],
      TIMEZONE: newConfig.TIMEZONE || config.TIMEZONE || 'UTC',

      THIRD_PARTY_API_TOKEN: mergeSecretField(config, newConfig, 'THIRD_PARTY_API_TOKEN', clearSecretFields),

      // ── 云端备份（WebDAV / S3）──
      BACKUP_ENABLED: pickBoolean(newConfig, 'BACKUP_ENABLED', config.BACKUP_ENABLED),
      BACKUP_PROVIDER:
        newConfig.BACKUP_PROVIDER === 's3' || newConfig.BACKUP_PROVIDER === 'webdav'
          ? newConfig.BACKUP_PROVIDER
          : config.BACKUP_PROVIDER || 'webdav',
      BACKUP_SCHEDULE:
        newConfig.BACKUP_SCHEDULE === 'off' ||
        newConfig.BACKUP_SCHEDULE === 'daily' ||
        newConfig.BACKUP_SCHEDULE === 'weekly'
          ? newConfig.BACKUP_SCHEDULE
          : config.BACKUP_SCHEDULE || 'off',
      BACKUP_HOUR: pickInt(newConfig, 'BACKUP_HOUR', config.BACKUP_HOUR ?? 3, 0, 23),
      BACKUP_WEEKLY_DAY: pickInt(newConfig, 'BACKUP_WEEKLY_DAY', config.BACKUP_WEEKLY_DAY ?? 1, 1, 7),
      BACKUP_RETENTION: pickInt(newConfig, 'BACKUP_RETENTION', config.BACKUP_RETENTION ?? 7, 1, 60),
      CLOUD_BACKUP_SCOPE:
        newConfig.CLOUD_BACKUP_SCOPE === 'data' || newConfig.CLOUD_BACKUP_SCOPE === 'settings'
          ? newConfig.CLOUD_BACKUP_SCOPE
          : config.CLOUD_BACKUP_SCOPE || 'settings',
      CLOUD_BACKUP_INCLUDE_SECRETS: pickBoolean(
        newConfig,
        'CLOUD_BACKUP_INCLUDE_SECRETS',
        config.CLOUD_BACKUP_INCLUDE_SECRETS
      ),
      CLOUD_BACKUP_ENCRYPT_PASSWORD: mergeSecretField(
        config,
        newConfig,
        'CLOUD_BACKUP_ENCRYPT_PASSWORD',
        clearSecretFields
      ),
      LOCAL_BACKUP_SCOPE:
        newConfig.LOCAL_BACKUP_SCOPE === 'data' || newConfig.LOCAL_BACKUP_SCOPE === 'settings'
          ? newConfig.LOCAL_BACKUP_SCOPE
          : config.LOCAL_BACKUP_SCOPE || 'data',
      LOCAL_BACKUP_INCLUDE_SECRETS: pickBoolean(
        newConfig,
        'LOCAL_BACKUP_INCLUDE_SECRETS',
        config.LOCAL_BACKUP_INCLUDE_SECRETS
      ),
      LOCAL_BACKUP_ENCRYPT_PASSWORD: mergeSecretField(
        config,
        newConfig,
        'LOCAL_BACKUP_ENCRYPT_PASSWORD',
        clearSecretFields
      ),
      WEBDAV_URL: pickString(newConfig, 'WEBDAV_URL', config.WEBDAV_URL || ''),
      WEBDAV_USERNAME: pickString(newConfig, 'WEBDAV_USERNAME', config.WEBDAV_USERNAME || ''),
      WEBDAV_PASSWORD: mergeSecretField(config, newConfig, 'WEBDAV_PASSWORD', clearSecretFields),
      WEBDAV_PATH: sanitizeBackupPath(
        newConfig.WEBDAV_PATH != null ? newConfig.WEBDAV_PATH : config.WEBDAV_PATH,
        'SubsTracker'
      ),
      S3_ENDPOINT: pickString(newConfig, 'S3_ENDPOINT', config.S3_ENDPOINT || ''),
      S3_REGION: pickString(newConfig, 'S3_REGION', config.S3_REGION || 'auto') || 'auto',
      S3_BUCKET: pickString(newConfig, 'S3_BUCKET', config.S3_BUCKET || ''),
      S3_ACCESS_KEY_ID: pickString(newConfig, 'S3_ACCESS_KEY_ID', config.S3_ACCESS_KEY_ID || ''),
      S3_SECRET_ACCESS_KEY: mergeSecretField(config, newConfig, 'S3_SECRET_ACCESS_KEY', clearSecretFields),
      S3_PREFIX: sanitizeBackupPath(
        newConfig.S3_PREFIX != null ? newConfig.S3_PREFIX : config.S3_PREFIX,
        'SubsTracker'
      ),
      S3_FORCE_PATH_STYLE: pickBoolean(
        newConfig,
        'S3_FORCE_PATH_STYLE',
        config.S3_FORCE_PATH_STYLE !== false
      ),

      DEBUG_LOGS: newConfig.DEBUG_LOGS === true,
      PAYMENT_HISTORY_LIMIT: Number.isFinite(Number(newConfig.PAYMENT_HISTORY_LIMIT))
        ? Math.min(1000, Math.max(10, Math.floor(Number(newConfig.PAYMENT_HISTORY_LIMIT))))
        : (config.PAYMENT_HISTORY_LIMIT || 100)
    };

    updatedConfig.NOTIFICATION_HOURS = sanitizeNotificationHours(newConfig.NOTIFICATION_HOURS);

    if (newConfig.ADMIN_PASSWORD) {
      updatedConfig.ADMIN_PASSWORD = newConfig.ADMIN_PASSWORD;
    }

    if (!updatedConfig.JWT_SECRET || updatedConfig.JWT_SECRET === 'your-secret-key') {
      updatedConfig.JWT_SECRET = generateRandomSecret();
      console.log('[安全] 生成新的JWT密钥');
    }

    await setConfig(env, updatedConfig);

    return new Response(
      JSON.stringify({ success: true }),
      { headers: { 'Content-Type': 'application/json' } }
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
