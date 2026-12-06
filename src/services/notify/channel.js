// @ts-check
/**
 * 通知渠道统一适配器协议
 *
 * 所有渠道实现均遵循此 shape：
 *
 *   export const xxxChannel = {
 *     name: 'xxx',                        // 渠道名（必须与 ENABLED_NOTIFIERS / 配置 key 保持一致）
 *     validateConfig(config) { ... },     // 返回 { ok: true } 或 { ok: false, error: '...' }
 *     async send(payload, config) { ... },// 实际发送
 *     async test(config) { ... }          // 用配置发送一条测试通知
 *   };
 *
 * 这样 dispatch / 通知日志 / 配置页测试按钮可以用同一份代码处理 9 种渠道。
 *
 */

/**
 * @typedef {Object} ChannelPayload 通知内容载荷
 * @property {string} title 标题
 * @property {string} content 正文（Markdown 风格，由各渠道按需转换）
 * @property {Object} [metadata] 元数据（tags、subscriptionId 等）
 */

/**
 * @typedef {Object} ChannelResult 渠道发送结果
 * @property {boolean} success 是否成功
 * @property {string} channel 渠道名
 * @property {string} [error] 失败原因（HTTP 错误、API 拒绝等）
 * @property {any} [raw] 三方接口原始返回，便于排查
 */

/**
 * @typedef {Object} ValidateResult
 * @property {boolean} ok
 * @property {string} [error]
 */

/**
 * @typedef {Object} Channel
 * @property {string} name
 * @property {(config: any) => ValidateResult} validateConfig
 * @property {(payload: ChannelPayload, config: any) => Promise<ChannelResult>} send
 * @property {(config: any) => Promise<ChannelResult>} test
 */

import { SECRET_FIELDS } from '../../api/handlers/config.js';

/**
 * Telegram MarkdownV2 转义。
 *
 * 修复 #81：订阅名包含 `_*[]()~`>#+-=|{}.!\\` 时 Telegram 会拒绝消息。
 * 注意：这个函数只用于发往 Telegram 的内容，不要污染其他渠道。
 *
 * @param {string} text
 * @returns {string}
 */
export function escapeMarkdownV2(text = '') {
  return String(text).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

/**
 * 把 commonContent 中的常见 Markdown 标记移除（用于纯文本渠道），
 * 同时避免误伤 URL 锚点（#anchor）、C#、乘号等正文字符。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripMarkdown(text = '') {
  return String(text)
    .replace(/(^|\n)#{1,6}\s+/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)），。！？、:：]|$)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1');
}

/**
 * UTF-8 安全 Base64 编码（避免 btoa 遇到非 Latin1 字符抛错）。
 *
 * @param {string} str
 * @returns {string}
 */
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * RFC 2047 UTF-8 Base64 HTTP 头编码（用于 ntfy Title 等不支持直接传非 ASCII 字节串的 HTTP 头）。
 * 纯可打印 ASCII 原样返回，含中文/Emoji 时自动编码，避免 Fetch Headers 抛出 ByteString TypeError。
 *
 * @param {string} value
 * @returns {string}
 */
export function encodeRfc2047(value) {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  if (!/[^\x20-\x7E]/.test(clean)) return clean;
  return `=?UTF-8?B?${utf8ToBase64(clean)}?=`;
}

/**
 * 带超时的 fetch 封装，防止单个卡死的通知端点拖垮整个 Cron 调度器。
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs=10000]
 * @returns {Promise<Response>}
 */
export function fetchWithTimeout(url, init = {}, timeoutMs = 10000) {
  const options = { ...init };
  if (!options.signal) {
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(timeoutMs);
      }
    } catch {
      /* ignore */
    }
  }
  return fetch(url, options);
}

/**
 * 从配置中提取需要脱敏的敏感字符串集合（含原始值与 URL 编码形式）。
 *
 * @param {any} config
 * @returns {string[]}
 */
export function collectSecrets(config) {
  if (!config || typeof config !== 'object') return [];
  /** @type {Set<string>} */
  const secrets = new Set();

  /** @param {unknown} v */
  const addSecret = (v) => {
    if (typeof v !== 'string') return;
    const trimmed = v.trim();
    if (trimmed.length < 3) return;
    secrets.add(trimmed);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && encoded.length >= 3) secrets.add(encoded);
    } catch {
      /* ignore */
    }
  };

  for (const field of SECRET_FIELDS) {
    addSecret(config[field]);
  }

  // 提取 BARK_SERVER 中内嵌的 Basic Auth 密码或自定义路径 key
  if (typeof config.BARK_SERVER === 'string' && config.BARK_SERVER.trim()) {
    try {
      const parsed = new URL(config.BARK_SERVER.trim());
      if (parsed.password) {
        addSecret(parsed.password);
        try { addSecret(decodeURIComponent(parsed.password)); } catch { /* ignore */ }
      }
      if (parsed.username) {
        addSecret(`${parsed.username}:${parsed.password}`);
      }
      if (parsed.pathname && parsed.pathname !== '/') {
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        if (seg && seg.length >= 6) addSecret(seg);
      }
    } catch {
      /* ignore */
    }
  }

  // 提取 WEBHOOK_HEADERS JSON 里的每个 header 值（如 Authorization: Bearer ...）
  if (typeof config.WEBHOOK_HEADERS === 'string' && config.WEBHOOK_HEADERS.trim()) {
    try {
      const parsed = JSON.parse(config.WEBHOOK_HEADERS);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const val of Object.values(parsed)) {
          addSecret(val);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 长的先替换，避免子串残留
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * 替换文本中可能回显的密钥与凭证。
 *
 * @param {string} text
 * @param {any} config
 * @returns {string}
 */
export function redactSecrets(text, config) {
  let out = String(text ?? '');
  if (!out) return out;
  for (const secret of collectSecrets(config)) {
    out = out.replaceAll(secret, '[REDACTED]');
  }
  return out;
}

/**
 * 清理并截断写入通知日志的 raw 字段（脱敏 + 防止超大 HTML 错误页撑爆 KV）。
 *
 * @param {any} raw
 * @param {any} config
 * @param {number} [maxChars=2000]
 * @returns {any}
 */
export function sanitizeRawForLog(raw, config, maxChars = 2000) {
  if (raw === undefined || raw === null) return raw;
  const secrets = collectSecrets(config);
  let serialized;
  try {
    serialized = typeof raw === 'string' ? raw : JSON.stringify(raw);
  } catch {
    serialized = String(raw);
  }
  for (const secret of secrets) {
    serialized = serialized.replaceAll(secret, '[REDACTED]');
  }
  if (serialized.length > maxChars) {
    return serialized.slice(0, maxChars) + '...(truncated)';
  }
  if (typeof raw === 'string') return serialized;
  try {
    return JSON.parse(serialized);
  } catch {
    return serialized;
  }
}

/**
 * 构造统一的成功结果。
 *
 * @param {string} name
 * @param {any} [raw]
 * @returns {ChannelResult}
 */
export function ok(name, raw) {
  return { success: true, channel: name, raw };
}

/**
 * 构造统一的失败结果。
 *
 * @param {string} name
 * @param {string} error
 * @param {any} [raw]
 * @returns {ChannelResult}
 */
export function fail(name, error, raw) {
  return { success: false, channel: name, error, raw };
}

/**
 * 把任意 error 转字符串（兼容 fetch 抛出的 TypeError、Response 等）。
 *
 * @param {any} err
 * @returns {string}
 */
export function errorMessage(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
