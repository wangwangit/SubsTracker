// @ts-check
/**
 * 含密钥/凭证的配置字段。
 *
 * 约定：
 * - 这些字段永远不会下发到浏览器（只返回空字符串 + `${KEY}_CONFIGURED` 标记）
 * - 备份导出默认清空，只有显式 includeSecrets 才写入
 */
const SECRET_FIELDS = [
  'TG_BOT_TOKEN',
  'NOTIFYX_API_KEY',
  'WEBHOOK_URL',
  'WEBHOOK_HEADERS',
  'WECHATBOT_WEBHOOK',
  'RESEND_API_KEY',
  'BARK_DEVICE_KEY',
  'THIRD_PARTY_API_TOKEN',
  'GOTIFY_APP_TOKEN',
  'SERVERCHAN_SENDKEY',
  'PUSHPLUS_TOKEN',
  'NTFY_TOKEN',
  'WPUSH_APIKEY',
  // 云端备份凭证
  'WEBDAV_PASSWORD',
  'S3_SECRET_ACCESS_KEY',
  // 备份文件加密口令（云端 / 本地各自独立）
  'CLOUD_BACKUP_ENCRYPT_PASSWORD',
  'LOCAL_BACKUP_ENCRYPT_PASSWORD'
];

export { SECRET_FIELDS };
