// @ts-check
/**
 * 备份载荷的构建与落库（与 HTTP 层解耦）
 *
 * 供两条路径复用：
 * - GET /api/backup（本地下载）
 * - 云端备份（WebDAV / S3）上传
 *
 * 设计约束：
 * - 默认导出不含密钥/密码，避免备份文件泄露
 * - JWT_SECRET 永不导出、导入时也不覆盖（避免会话被意外作废）
 * - 订阅 + reminder_rules 一并导出，保证多规则提醒可无损迁移
 */
import { getConfig, setConfig } from '../../data/config.js';
import * as subRepo from '../../data/subscriptions.repo.js';
import * as remindersRepo from '../../data/reminders.repo.js';
import { getCategories } from '../../data/categories.js';
import { putKVJson } from '../../data/kv.js';
import { SECRET_FIELDS } from '../../data/secret-fields.js';
import { VERSION } from '../../core/version.js';

export const BACKUP_FORMAT = 'substracker-backup';
export const BACKUP_VERSION = 1;

export const BACKUP_SCOPES = ['data', 'settings'];

/** 永不导出/覆盖的字段 */
export const NEVER_EXPORT_FIELDS = ['JWT_SECRET', 'ADMIN_PASSWORD'];

/**
 * 「设置」范围不参与备份的配置：云存储凭证、备份计划与备份自身配置。
 * 避免恢复别的实例的备份时把当前备份通道/计划改掉。
 */
export const SETTINGS_EXCLUDED_FIELDS = [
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
  'S3_FORCE_PATH_STYLE',
  'BACKUP_ENABLED',
  'BACKUP_PROVIDER',
  'BACKUP_SCHEDULE',
  'BACKUP_HOUR',
  'BACKUP_WEEKLY_DAY',
  'BACKUP_RETENTION',
  'CLOUD_BACKUP_SCOPE',
  'CLOUD_BACKUP_INCLUDE_SECRETS',
  'CLOUD_BACKUP_ENCRYPT_PASSWORD',
  'LOCAL_BACKUP_SCOPE',
  'LOCAL_BACKUP_INCLUDE_SECRETS',
  'LOCAL_BACKUP_ENCRYPT_PASSWORD'
];

/**
 * @param {unknown} value
 * @returns {'data'|'settings'}
 */
export function normalizeScope(value) {
  return value === 'data' ? 'data' : 'settings';
}

/**
 * 构造可导出的配置副本
 *
 * @param {any} config
 * @param {'data'|'settings'} scope
 * @param {boolean} includeSecrets
 */
export function buildExportConfig(config, scope, includeSecrets) {
  if (normalizeScope(scope) === 'data') return undefined;

  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(config || {})) {
    if (key === 'JWT_SECRET' || SETTINGS_EXCLUDED_FIELDS.includes(key)) continue;
    out[key] = value;
  }

  if (!includeSecrets) {
    delete out.ADMIN_PASSWORD;
    for (const key of SECRET_FIELDS) {
      if (key in out) out[key] = '';
    }
  }

  return out;
}

/**
 * 构建完整备份对象
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{ scope?: 'data'|'settings', includeSecrets?: boolean, now?: Date }} [options]
 */
export async function buildBackupPayload(env, options = {}) {
  const scope = normalizeScope(options.scope);
  const includeSecrets = scope === 'settings' && options.includeSecrets === true;
  const exportedAt = (options.now instanceof Date ? options.now : new Date()).toISOString();

  const config = await getConfig(env);
  const categories = await getCategories(env);
  const subscriptions = await subRepo.listAll(env);

  /** @type {Record<string, any[]>} */
  const reminderRules = {};
  for (const sub of subscriptions) {
    if (!sub || !sub.id) continue;
    let rules = await remindersRepo.listForSubscription(env, sub.id);
    if (rules.length === 0) {
      rules = [remindersRepo.legacyFieldToRule(sub)];
    }
    reminderRules[sub.id] = rules;
  }

  // 导出体不附带运行时附加字段
  const cleanSubs = subscriptions.map((sub) => {
    const { reminderRules: _rr, reminderRulesSummary: _rs, ...rest } = sub || {};
    return rest;
  });

  /** @type {Record<string, any>} */
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: VERSION,
    exportedAt,
    scope,
    includeSecrets,
    categories,
    subscriptions: cleanSubs,
    reminderRules
  };

  if (scope === 'settings') {
    payload.config = buildExportConfig(config, scope, includeSecrets);
  }

  return payload;
}

/**
 * @param {any} sub
 * @param {number} index
 * @returns {string|null} 错误信息
 */
function validateSubscriptionEntry(sub, index) {
  if (!sub || typeof sub !== 'object') {
    return `subscriptions[${index}] 不是对象`;
  }
  if (typeof sub.id !== 'string' || !sub.id.trim()) {
    return `subscriptions[${index}] 缺少有效 id`;
  }
  if (typeof sub.name !== 'string' || !sub.name.trim()) {
    return `subscriptions[${index}] 缺少 name`;
  }
  if (!sub.expiryDate || Number.isNaN(new Date(sub.expiryDate).getTime())) {
    return `subscriptions[${index}] 缺少有效 expiryDate`;
  }
  return null;
}

/**
 * 校验备份结构
 * @param {any} raw
 * @returns {{ ok: true, backup: any } | { ok: false, message: string }}
 */
export function validateBackup(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: '备份内容不是有效 JSON 对象' };
  }
  if (raw.format && raw.format !== BACKUP_FORMAT) {
    return { ok: false, message: `不支持的备份格式: ${raw.format}` };
  }
  if (raw.version != null && Number(raw.version) > BACKUP_VERSION) {
    return { ok: false, message: `备份版本过高 (${raw.version})，请升级应用后再导入` };
  }
  if (!Array.isArray(raw.subscriptions)) {
    return { ok: false, message: '备份缺少 subscriptions 数组' };
  }
  for (let i = 0; i < raw.subscriptions.length; i++) {
    const err = validateSubscriptionEntry(raw.subscriptions[i], i);
    if (err) return { ok: false, message: err };
  }
  if (raw.reminderRules != null && typeof raw.reminderRules !== 'object') {
    return { ok: false, message: 'reminderRules 必须是对象' };
  }
  return { ok: true, backup: raw };
}

/**
 * 合并配置：默认不覆盖密钥空值；includeSecrets 时才写入非空密钥
 *
 * @param {any} current
 * @param {any} incoming
 * @param {boolean} includeSecrets
 */
function mergeConfig(current, incoming, includeSecrets) {
  if (!incoming || typeof incoming !== 'object') return current;

  /** @type {Record<string, any>} */
  const next = { ...current };

  for (const [key, value] of Object.entries(incoming)) {
    if (NEVER_EXPORT_FIELDS.includes(key) || key === 'JWT_SECRET') continue;
    if (SETTINGS_EXCLUDED_FIELDS.includes(key)) continue;

    if (SECRET_FIELDS.includes(key) || key === 'ADMIN_PASSWORD') {
      if (!includeSecrets) continue;
      if (typeof value === 'string' && value.trim() !== '') {
        next[key] = value;
      }
      continue;
    }

    if (value !== undefined) {
      next[key] = value;
    }
  }

  // 始终保留现有 JWT
  next.JWT_SECRET = current.JWT_SECRET;
  return next;
}

/**
 * 备份恢复失败时抛出的可读错误
 * @param {string} message
 * @param {number} [status]
 */
function backupError(message, status = 400) {
  const error = new Error(message);
  // @ts-ignore
  error.status = status;
  return error;
}

/**
 * 把备份内容写回 KV（订阅 / 提醒规则 / 分类 / 配置）
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {any} rawBackup
 * @param {{ mode?: 'merge'|'replace' }} [options]
 */
export async function applyBackupPayload(env, rawBackup, options = {}) {
  const mode = options.mode === 'replace' ? 'replace' : 'merge';

  const validated = validateBackup(rawBackup);
  if (!validated.ok) {
    throw backupError(/** @type {any} */ (validated).message, 400);
  }
  const backup = /** @type {any} */ (validated).backup;

  // 范围与是否含密钥以备份文件自身记录为准，避免请求侧越权覆盖
  const scope = backup.scope === 'data' ? 'data' : 'settings';
  const includeSecrets = scope === 'settings' && backup.includeSecrets === true;

  // 先写订阅/规则，再写配置：避免配置已改但数据半残
  const incomingSubs = backup.subscriptions.filter((s) => s && typeof s.id === 'string' && s.id);
  if (mode === 'replace' && incomingSubs.length === 0) {
    throw backupError('覆盖模式拒绝空订阅列表（请确认备份完整或改用合并模式）', 400);
  }

  const rulesMap =
    backup.reminderRules && typeof backup.reminderRules === 'object' ? backup.reminderRules : {};

  let importedSubs = 0;
  let importedRules = 0;

  if (mode === 'replace') {
    const existing = await subRepo.listAll(env);
    for (const sub of existing) {
      if (sub && sub.id) {
        await remindersRepo.clearForSubscription(env, sub.id);
      }
    }
    await subRepo.replaceAll(env, incomingSubs);
    importedSubs = incomingSubs.length;
  } else {
    for (const sub of incomingSubs) {
      await subRepo.save(env, sub);
      importedSubs++;
    }
  }

  for (const sub of incomingSubs) {
    let rules = Array.isArray(rulesMap[sub.id]) ? rulesMap[sub.id] : null;
    if (!rules && Array.isArray(sub.reminderRules)) rules = sub.reminderRules;
    if (rules && rules.length > 0) {
      const normalized = rules.map((r) => remindersRepo.normalizeRule(r));
      await remindersRepo.replaceForSubscription(env, sub.id, normalized);
      importedRules += normalized.length;
      try {
        const { syncLegacyReminderFields } = await import('../../data/subscriptions.js');
        await syncLegacyReminderFields(env, sub.id, normalized);
      } catch {
        /* ignore */
      }
    }
  }

  // 分类
  if (Array.isArray(backup.categories)) {
    const cats = backup.categories
      .filter((c) => typeof c === 'string' && c.trim())
      .map((c) => c.trim());
    if (mode === 'replace') {
      await putKVJson(env, 'categories', [...new Set(cats)].sort());
    } else {
      const existing = await getCategories(env);
      const set = new Set([...existing, ...cats]);
      await putKVJson(env, 'categories', [...set].sort());
    }
  }

  // 配置放最后；「数据」范围不写设置
  if (scope === 'settings' && backup.config && typeof backup.config === 'object') {
    const currentConfig = await getConfig(env);
    const merged = mergeConfig(currentConfig, backup.config, includeSecrets);
    await setConfig(env, merged);
  }

  return {
    mode,
    subscriptions: importedSubs,
    reminderRules: importedRules,
    categories: Array.isArray(backup.categories) ? backup.categories.length : 0,
    configRestored: scope === 'settings' && !!backup.config,
    secretsApplied: includeSecrets,
    scope
  };
}
