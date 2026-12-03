// @ts-check
/**
 * 备份文件加密（AES-256-GCM + PBKDF2-SHA256）
 *
 * 设计要点：
 * - 只对备份 JSON 加密，不改文件名，云端列表/保留份数逻辑不受影响
 * - 口令不落盘、不导出；加盐 + 随机 IV，每次加密结果都不同
 * - GCM 自带完整性校验：密码错误或文件被改都会解密失败
 * - 实现方式参考 NodeWarden 的 backup-settings-crypto（WebCrypto AES-GCM 信封）
 */

export const ENCRYPTED_BACKUP_FORMAT = 'substracker-backup-encrypted';
export const ENCRYPTED_BACKUP_VERSION = 1;
export const DEFAULT_PBKDF2_ITERATIONS = 100000;
const PBKDF2_MIN_ITERATIONS = 10000;
const PBKDF2_MAX_ITERATIONS = 1000000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BITS = 256;

/**
 * @param {string} message
 * @param {number} [status]
 */
function cryptoError(message, status = 400) {
  const error = new Error(message);
  // @ts-ignore
  error.status = status;
  return error;
}

/** @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** @param {string} value */
function base64ToBytes(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return new Uint8Array(0);
  let binary;
  try {
    binary = atob(normalized);
  } catch {
    throw cryptoError('加密备份内容损坏：base64 解析失败', 400);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * @param {string} password
 * @param {Uint8Array} salt
 * @param {number} iterations
 */
async function deriveKey(password, salt, iterations) {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: KEY_BITS },
    false,
    ['encrypt', 'decrypt']
  );
}

/** @param {any} value */
function normalizeIterations(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_PBKDF2_ITERATIONS;
  return Math.max(PBKDF2_MIN_ITERATIONS, Math.min(PBKDF2_MAX_ITERATIONS, Math.floor(parsed)));
}

/**
 * 加密一段 JSON 文本，返回可直接上传的信封 JSON 字符串
 * @param {string} plaintext
 * @param {string} password
 * @param {{ iterations?: number }} [options]
 */
export async function encryptBackupText(plaintext, password, options = {}) {
  const secret = String(password || '');
  if (!secret) throw cryptoError('请先配置备份加密密码', 400);

  const iterations = normalizeIterations(options.iterations);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(secret, salt, iterations);

  let ciphertext;
  try {
    ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext))
    );
  } catch {
    throw cryptoError('备份加密失败', 500);
  }

  return JSON.stringify({
    format: ENCRYPTED_BACKUP_FORMAT,
    version: ENCRYPTED_BACKUP_VERSION,
    cipher: 'AES-256-GCM',
    kdf: {
      name: 'PBKDF2-SHA256',
      iterations,
      salt: bytesToBase64(salt)
    },
    iv: bytesToBase64(iv),
    data: bytesToBase64(ciphertext)
  });
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function isEncryptedBackup(value) {
  return !!value && typeof value === 'object' && value.format === ENCRYPTED_BACKUP_FORMAT;
}

/**
 * 解密信封，返回原始 JSON 文本
 * @param {any} envelope
 * @param {string} password
 */
export async function decryptBackupText(envelope, password) {
  if (!isEncryptedBackup(envelope)) {
    throw cryptoError('不是加密备份文件', 400);
  }
  if (Number(envelope.version) > ENCRYPTED_BACKUP_VERSION) {
    throw cryptoError(`加密备份版本过高 (${envelope.version})，请升级应用后再恢复`, 400);
  }

  const secret = String(password || '');
  if (!secret) throw cryptoError('该备份已加密，请先填写备份密码', 400);

  const kdf = envelope.kdf || {};
  const salt = base64ToBytes(kdf.salt);
  const iv = base64ToBytes(envelope.iv);
  const data = base64ToBytes(envelope.data);
  if (!salt.length || iv.length !== IV_BYTES || !data.length) {
    throw cryptoError('加密备份内容不完整', 400);
  }

  const key = await deriveKey(secret, salt, normalizeIterations(kdf.iterations));
  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    return new TextDecoder().decode(plaintext);
  } catch {
    throw cryptoError('解密失败：备份密码不对，或文件已损坏', 400);
  }
}
