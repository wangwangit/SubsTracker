import { getKVJson, putKVJson } from './kv.js';

const DEFAULT_CONFIG = {
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'password',
  TG_BOT_TOKEN: '',
  TG_CHAT_ID: '',
  TG_TOPIC_ID: '',
  NOTIFYX_API_KEY: '',
  WEBHOOK_URL: '',
  WEBHOOK_METHOD: 'POST',
  WEBHOOK_HEADERS: '',
  WEBHOOK_TEMPLATE: '',
  SHOW_LUNAR: false,
  WECHATBOT_WEBHOOK: '',
  WECHATBOT_MSG_TYPE: 'text',
  WECHATBOT_AT_MOBILES: '',
  WECHATBOT_AT_ALL: 'false',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  EMAIL_FROM_NAME: '订阅提醒系统',
  EMAIL_TO: '',
  BARK_DEVICE_KEY: '',
  BARK_SERVER: 'https://api.day.app',
  BARK_IS_ARCHIVE: 'false',
  ENABLED_NOTIFIERS: ['notifyx'],
  THEME_MODE: 'system',
  TIMEZONE: 'Asia/Shanghai',
  NOTIFICATION_HOURS: [],
  THIRD_PARTY_API_TOKEN: '',
  DEBUG_LOGS: false,
  PAYMENT_HISTORY_LIMIT: 100,
  GOTIFY_SERVER_URL: '',
  GOTIFY_APP_TOKEN: '',
  SERVERCHAN_SENDKEY: '',
  PUSHPLUS_TOKEN: '',
  PUSHPLUS_TOPIC: '',
  PUSHPLUS_CHANNEL: '',
  NTFY_SERVER: 'https://ntfy.sh',
  NTFY_TOPIC: '',
  NTFY_TOKEN: '',
  WPUSH_APIKEY: '',
  WPUSH_CHANNEL: '',
  WPUSH_TOPIC_CODE: '',

  // 云端备份（WebDAV / S3）
  BACKUP_ENABLED: false,
  BACKUP_PROVIDER: 'webdav',
  BACKUP_SCHEDULE: 'off',
  BACKUP_HOUR: 3,
  BACKUP_WEEKLY_DAY: 1,
  BACKUP_RETENTION: 7,
  CLOUD_BACKUP_SCOPE: 'settings',
  CLOUD_BACKUP_INCLUDE_SECRETS: false,
  CLOUD_BACKUP_ENCRYPT_PASSWORD: '',
  WEBDAV_URL: '',
  WEBDAV_USERNAME: '',
  WEBDAV_PASSWORD: '',
  WEBDAV_PATH: 'SubsTracker',
  S3_ENDPOINT: '',
  S3_REGION: 'auto',
  S3_BUCKET: '',
  S3_ACCESS_KEY_ID: '',
  S3_SECRET_ACCESS_KEY: '',
  S3_PREFIX: 'SubsTracker',
  S3_FORCE_PATH_STYLE: true,

  // 本地备份（手动下载）
  LOCAL_BACKUP_SCOPE: 'data',
  LOCAL_BACKUP_INCLUDE_SECRETS: false,
  LOCAL_BACKUP_ENCRYPT_PASSWORD: ''
};

async function getConfig(env) {
  if (!env.SUBSCRIPTIONS_KV) {
    console.error('[配置] KV存储未绑定');
    throw new Error('KV存储未绑定');
  }
  const data = await env.SUBSCRIPTIONS_KV.get('config');
  console.log('[配置] 从KV读取配置:', data ? '成功' : '空配置');
  let config = data ? JSON.parse(data) : {};

  // 兼容旧版全局备份加密 / 包含密钥配置，迁移到云端独立配置后删除旧键
  let migrated = false;
  if ('BACKUP_INCLUDE_SECRETS' in config) {
    if (!('CLOUD_BACKUP_INCLUDE_SECRETS' in config)) {
      config.CLOUD_BACKUP_INCLUDE_SECRETS = config.BACKUP_INCLUDE_SECRETS === true;
    }
    delete config.BACKUP_INCLUDE_SECRETS;
    migrated = true;
  }
  if ('BACKUP_ENCRYPT' in config || 'BACKUP_ENCRYPT_PASSWORD' in config) {
    if (!('CLOUD_BACKUP_ENCRYPT_PASSWORD' in config) && typeof config.BACKUP_ENCRYPT_PASSWORD === 'string') {
      config.CLOUD_BACKUP_ENCRYPT_PASSWORD = config.BACKUP_ENCRYPT_PASSWORD;
    }
    delete config.BACKUP_ENCRYPT;
    delete config.BACKUP_ENCRYPT_PASSWORD;
    migrated = true;
  }

  let jwtSecret = config.JWT_SECRET;
  let jwtChanged = false;
  if (!jwtSecret) {
    console.log('[配置] 生成新的JWT密钥');
    jwtSecret = crypto.randomUUID();
    jwtChanged = true;
  }

  if (migrated || jwtChanged) {
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({ ...config, JWT_SECRET: jwtSecret }));
  }

  return {
    ...DEFAULT_CONFIG,
    ...config,
    JWT_SECRET: jwtSecret
  };
}

async function setConfig(env, config) {
  await putKVJson(env, 'config', config);
}

export {
  DEFAULT_CONFIG,
  getConfig,
  setConfig
};
