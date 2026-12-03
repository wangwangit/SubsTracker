// @ts-check
/**
 * 云端备份编排：WebDAV / S3
 *
 * 能力：
 * - 立即备份（复用 /api/backup 的导出载荷）
 * - 连接测试（可用未保存的表单值覆盖已保存配置）
 * - 列出远端备份 / 从远端恢复
 * - 保留份数（超出后删除最旧的）
 * - 定时备份（每小时 Cron 触发，按配置的时区 + 小时 + 周期判断）
 */
import { getConfig } from '../../data/config.js';
import { getKVJson, putKVJson } from '../../data/kv.js';
import { getNowInTimezone } from '../../core/time.js';
import { buildBackupPayload, applyBackupPayload } from './payload.js';
import {
  decryptBackupText,
  encryptBackupText,
  isEncryptedBackup
} from './crypto.js';
import * as webdav from './webdav.js';
import * as s3 from './s3.js';

export const CLOUD_BACKUP_STATE_KEY = 'cloud_backup_state';
export const CLOUD_BACKUP_FILE_PREFIX = 'substracker-backup-';

/** 云端备份相关配置字段（用于测试时合并未保存的表单值） */
export const CLOUD_BACKUP_FIELDS = [
  'BACKUP_ENABLED',
  'BACKUP_PROVIDER',
  'BACKUP_SCHEDULE',
  'BACKUP_HOUR',
  'BACKUP_WEEKLY_DAY',
  'BACKUP_RETENTION',
  'CLOUD_BACKUP_SCOPE',
  'CLOUD_BACKUP_INCLUDE_SECRETS',
  'CLOUD_BACKUP_ENCRYPT_PASSWORD',
  'WEBDAV_URL',
  'WEBDAV_USERNAME',
  'WEBDAV_PASSWORD',
  'WEBDAV_PATH',
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_PREFIX',
  'S3_FORCE_PATH_STYLE'
];

/**
 * @param {string} message
 * @param {number} [status]
 */
function backupError(message, status = 500) {
  const error = new Error(message);
  // @ts-ignore
  error.status = status;
  return error;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** @param {any} config */
export function providerOf(config) {
  return config && config.BACKUP_PROVIDER === 's3' ? 's3' : 'webdav';
}

/**
 * 用请求里的值覆盖已保存配置（空字符串视为“不修改”，便于密钥留空）
 * @param {any} config
 * @param {any} overrides
 */
export function mergeCloudBackupOverrides(config, overrides) {
  if (!overrides || typeof overrides !== 'object') return { ...config };
  /** @type {any} */
  const next = { ...config };
  for (const key of CLOUD_BACKUP_FIELDS) {
    if (!(key in overrides)) continue;
    const value = overrides[key];
    if (value == null) continue;
    if (typeof value === 'string' && !value.trim()) continue;
    next[key] = value;
  }
  return next;
}

/** @param {any} config */
function webdavConfigFrom(config) {
  return {
    url: config.WEBDAV_URL,
    username: config.WEBDAV_USERNAME,
    password: config.WEBDAV_PASSWORD,
    remotePath: config.WEBDAV_PATH || 'SubsTracker'
  };
}

/** @param {any} config */
function s3ConfigFrom(config) {
  return {
    endpoint: config.S3_ENDPOINT,
    bucket: config.S3_BUCKET,
    region: config.S3_REGION || 'auto',
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    prefix: config.S3_PREFIX || 'SubsTracker',
    forcePathStyle: config.S3_FORCE_PATH_STYLE !== false
  };
}

/**
 * 备份文件名：substracker-backup-YYYYMMDD-HHmmss.json（按配置时区）
 * @param {any} config
 * @param {Date} [now]
 */
export function buildBackupFileName(config, now = new Date()) {
  const { parts } = getNowInTimezone(config.TIMEZONE || 'Asia/Shanghai', now);
  const stamp = `${parts.year}${pad2(parts.month)}${pad2(parts.day)}-${pad2(parts.hour)}${pad2(parts.minute)}${pad2(parts.second)}`;
  return `${CLOUD_BACKUP_FILE_PREFIX}${stamp}.json`;
}

/**
 * 读取当前备份状态（上次运行结果 / 定时去重日期）
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function getCloudBackupState(env) {
  return getKVJson(env, CLOUD_BACKUP_STATE_KEY, {});
}

/**
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {Record<string, any>} patch
 */
async function saveCloudBackupState(env, patch) {
  const current = await getCloudBackupState(env);
  await putKVJson(env, CLOUD_BACKUP_STATE_KEY, { ...current, ...patch });
}

/**
 * 列出远端备份（只保留本项目的备份文件）
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ overrides?: any, config?: any }} [options]
 */
export async function listCloudBackups(env, options = {}) {
  // 允许直接传入已合并的配置：定时/覆盖项备份时列表必须与上传使用同一个后端
  const config = options.config || mergeCloudBackupOverrides(await getConfig(env), options.overrides);
  const provider = providerOf(config);

  /** @type {Array<{ name: string, path: string, size: number|null, modifiedAt: string|null }>} */
  let items;

  if (provider === 's3') {
    const client = s3.normalizeS3Config(s3ConfigFrom(config));
    const objects = await s3.listObjects(client);
    items = objects.map((item) => ({
      name: item.name,
      path: item.key,
      size: item.size,
      modifiedAt: item.modifiedAt
    }));
  } else {
    const client = webdav.normalizeWebdavConfig(webdavConfigFrom(config));
    const files = await webdav.listFiles(client);
    items = files.map((item) => ({
      name: item.name,
      path: item.url,
      size: item.size,
      modifiedAt: item.modifiedAt
    }));
  }

  return items
    .filter((item) => item.name.startsWith(CLOUD_BACKUP_FILE_PREFIX) && item.name.endsWith('.json'))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/**
 * 保留最近 N 份，删除多余的
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {any} config
 * @param {'webdav'|'s3'} provider
 */
async function pruneCloudBackups(env, config, provider) {
  const keep = Math.max(1, Math.min(60, Number(config.BACKUP_RETENTION) || 7));
  const items = await listCloudBackups(env, { config });
  if (items.length <= keep) return 0;

  const stale = items.slice(keep);
  let removed = 0;

  if (provider === 's3') {
    const client = s3.normalizeS3Config(s3ConfigFrom(config));
    for (const item of stale) {
      await s3.deleteObject(client, item.path);
      removed++;
    }
  } else {
    const client = webdav.normalizeWebdavConfig(webdavConfigFrom(config));
    for (const item of stale) {
      await webdav.deleteFile(client, item.path);
      removed++;
    }
  }

  return removed;
}

/**
 * 立即执行一次云端备份
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ trigger?: string, overrides?: any, now?: Date }} [options]
 */
export async function runCloudBackup(env, options = {}) {
  const config = mergeCloudBackupOverrides(await getConfig(env), options.overrides);
  const provider = providerOf(config);
  const scope = config.CLOUD_BACKUP_SCOPE === 'data' ? 'data' : 'settings';
  const includeSecrets = scope === 'settings' && config.CLOUD_BACKUP_INCLUDE_SECRETS === true;
  const password =
    typeof config.CLOUD_BACKUP_ENCRYPT_PASSWORD === 'string' ? config.CLOUD_BACKUP_ENCRYPT_PASSWORD : '';
  const encrypt = password.length > 0;
  const trigger = options.trigger || 'manual';
  const now = options.now instanceof Date ? options.now : new Date();

  try {
    if (includeSecrets && !encrypt) {
      throw backupError('备份包含密钥时请先设置云端备份密码（留空即明文上传）', 400);
    }
    const payload = await buildBackupPayload(env, { scope, includeSecrets, now });
    const fileName = buildBackupFileName(config, now);
    let body = JSON.stringify(payload, null, 2);

    if (encrypt) {
      body = await encryptBackupText(body, password);
    }

    let file;
    if (provider === 's3') {
      const client = s3.normalizeS3Config(s3ConfigFrom(config));
      file = await s3.putObject(client, fileName, body);
    } else {
      const client = webdav.normalizeWebdavConfig(webdavConfigFrom(config));
      file = await webdav.putFile(client, fileName, body);
    }

    const pruned = await pruneCloudBackups(env, config, provider).catch((error) => {
      console.error('[backup] 清理旧备份失败:', error && error.message ? error.message : error);
      return 0;
    });

    await saveCloudBackupState(env, {
      lastRunAt: payload.exportedAt,
      lastStatus: 'success',
      lastMessage: encrypt ? '备份成功（已加密）' : '备份成功',
      lastFile: fileName,
      lastSize: body.length,
      lastProvider: provider,
      lastTrigger: trigger
    });

    return {
      provider,
      providerLabel: provider === 's3' ? 'S3' : 'WebDAV',
      file: fileName,
      remotePath: file,
      size: body.length,
      at: payload.exportedAt,
      trigger,
      scope,
      includeSecrets,
      encrypted: encrypt,
      pruned
    };
  } catch (error) {
    await saveCloudBackupState(env, {
      lastRunAt: new Date().toISOString(),
      lastStatus: 'failed',
      lastMessage: error && error.message ? error.message : String(error),
      lastProvider: provider,
      lastTrigger: trigger
    });
    throw error;
  }
}

/**
 * 连接测试
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {any} [overrides]
 */
export async function testCloudBackupTarget(env, overrides) {
  const config = mergeCloudBackupOverrides(await getConfig(env), overrides);
  const provider = providerOf(config);

  if (provider === 's3') {
    const client = s3.normalizeS3Config(s3ConfigFrom(config));
    const message = await s3.testConnection(client);
    return { provider, message };
  }

  const client = webdav.normalizeWebdavConfig(webdavConfigFrom(config));
  const message = await webdav.testConnection(client);
  return { provider, message };
}

/**
 * 从远端备份恢复
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ file: string, mode?: 'merge'|'replace', includeSecrets?: boolean, password?: string }} options
 */
export async function restoreFromCloudBackup(env, options) {
  const file = String(options.file || '').trim();
  if (!file) throw backupError('请选择要恢复的备份文件', 400);

  const config = await getConfig(env);
  const provider = providerOf(config);
  const items = await listCloudBackups(env);
  const target = items.find((item) => item.name === file || item.path === file);
  if (!target) throw backupError('远端找不到该备份文件（可能已被清理）', 404);

  let text;
  if (provider === 's3') {
    const client = s3.normalizeS3Config(s3ConfigFrom(config));
    text = await s3.getObject(client, target.path);
  } else {
    const client = webdav.normalizeWebdavConfig(webdavConfigFrom(config));
    text = await webdav.getFile(client, target.path);
  }

  let backup;
  try {
    backup = JSON.parse(text);
  } catch {
    throw backupError('备份文件不是合法 JSON', 400);
  }

  let encrypted = false;
  if (isEncryptedBackup(backup)) {
    encrypted = true;
    const password =
      String(options.password || '') ||
      (typeof config.CLOUD_BACKUP_ENCRYPT_PASSWORD === 'string' ? config.CLOUD_BACKUP_ENCRYPT_PASSWORD : '');
    if (!password) throw backupError('该备份已加密，请输入云端备份密码', 400);
    const plaintext = await decryptBackupText(backup, password);
    try {
      backup = JSON.parse(plaintext);
    } catch {
      throw backupError('解密后的备份内容不是合法 JSON', 400);
    }
  }

  const stats = await applyBackupPayload(env, backup, { mode: options.mode });

  return { file: target.name, encrypted, ...stats };
}

/**
 * 汇总云端备份配置与状态（给前端展示，密钥只返回“是否已配置”）
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function getCloudBackupStatus(env) {
  const config = await getConfig(env);
  const state = await getCloudBackupState(env);

  return {
    enabled: config.BACKUP_ENABLED === true,
    provider: providerOf(config),
    schedule: config.BACKUP_SCHEDULE || 'off',
    hour: Number(config.BACKUP_HOUR) || 0,
    weeklyDay: Number(config.BACKUP_WEEKLY_DAY) || 1,
    retention: Number(config.BACKUP_RETENTION) || 7,
    scope: config.CLOUD_BACKUP_SCOPE === 'data' ? 'data' : 'settings',
    includeSecrets: config.CLOUD_BACKUP_SCOPE !== 'data' && config.CLOUD_BACKUP_INCLUDE_SECRETS === true,
    encryptPasswordConfigured:
      typeof config.CLOUD_BACKUP_ENCRYPT_PASSWORD === 'string' &&
      config.CLOUD_BACKUP_ENCRYPT_PASSWORD.length > 0,
    local: {
      scope: config.LOCAL_BACKUP_SCOPE === 'settings' ? 'settings' : 'data',
      includeSecrets: config.LOCAL_BACKUP_SCOPE === 'settings' && config.LOCAL_BACKUP_INCLUDE_SECRETS === true,
      encryptPasswordConfigured:
        typeof config.LOCAL_BACKUP_ENCRYPT_PASSWORD === 'string' &&
        config.LOCAL_BACKUP_ENCRYPT_PASSWORD.length > 0
    },
    webdav: {
      url: config.WEBDAV_URL || '',
      username: config.WEBDAV_USERNAME || '',
      path: config.WEBDAV_PATH || 'SubsTracker',
      passwordConfigured: typeof config.WEBDAV_PASSWORD === 'string' && config.WEBDAV_PASSWORD.length > 0
    },
    s3: {
      endpoint: config.S3_ENDPOINT || '',
      bucket: config.S3_BUCKET || '',
      region: config.S3_REGION || 'auto',
      accessKeyId: config.S3_ACCESS_KEY_ID || '',
      prefix: config.S3_PREFIX || 'SubsTracker',
      forcePathStyle: config.S3_FORCE_PATH_STYLE !== false,
      secretConfigured:
        typeof config.S3_SECRET_ACCESS_KEY === 'string' && config.S3_SECRET_ACCESS_KEY.length > 0
    },
    lastRun: {
      at: state.lastRunAt || null,
      status: state.lastStatus || null,
      message: state.lastMessage || '',
      file: state.lastFile || '',
      size: state.lastSize || null,
      provider: state.lastProvider || null,
      trigger: state.lastTrigger || null
    }
  };
}

/**
 * 定时备份入口（由 scheduled handler 每小时调用一次）
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {Date} [now]
 */
export async function maybeRunScheduledBackup(env, now = new Date()) {
  const config = await getConfig(env);

  if (config.BACKUP_ENABLED !== true) return { ran: false, reason: 'disabled' };

  const schedule = config.BACKUP_SCHEDULE || 'off';
  if (schedule !== 'daily' && schedule !== 'weekly') return { ran: false, reason: 'schedule-off' };

  const timezone = config.TIMEZONE || 'Asia/Shanghai';
  const { parts, hourString } = getNowInTimezone(timezone, now);
  const targetHour = pad2(Math.max(0, Math.min(23, Number(config.BACKUP_HOUR) || 0)));
  if (hourString !== targetHour) return { ran: false, reason: 'hour-mismatch' };

  if (schedule === 'weekly') {
    const utcDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
    const isoDay = utcDay === 0 ? 7 : utcDay;
    const targetDay = Math.max(1, Math.min(7, Number(config.BACKUP_WEEKLY_DAY) || 1));
    if (isoDay !== targetDay) return { ran: false, reason: 'weekday-mismatch' };
  }

  const dateKey = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  const state = await getCloudBackupState(env);
  if (state.lastScheduleDate === dateKey) return { ran: false, reason: 'already-ran-today' };

  // 先记日期再执行：避免同一小时被重复触发时重复上传
  await saveCloudBackupState(env, { lastScheduleDate: dateKey, lastScheduleAt: now.toISOString() });

  try {
    const result = await runCloudBackup(env, { trigger: 'schedule', now });
    return { ran: true, ...result };
  } catch (error) {
    console.error('[backup] 定时备份失败:', error && error.message ? error.message : error);
    return {
      ran: false,
      reason: 'error',
      message: error && error.message ? error.message : String(error)
    };
  }
}
