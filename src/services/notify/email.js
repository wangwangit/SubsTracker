// @ts-check
/**
 * 邮件通知渠道
 *
 * 支持两种发送方式（EMAIL_PROVIDER）：
 * - resend：调用 Resend HTTP API（RESEND_API_KEY）
 * - cloudflare：通过 Workers 的 send_email 绑定（env.EMAIL）走 Email Routing
 */
import { ok, fail, errorMessage, stripMarkdown } from './channel.js';
import { formatLocalDate } from '../../core/time.js';

const PROVIDER_RESEND = 'resend';
const PROVIDER_CLOUDFLARE = 'cloudflare';

/**
 * 归一化发送方式；未配置或非法值一律回退 Resend，保证老配置行为不变。
 * @param {any} config
 * @returns {'resend' | 'cloudflare'}
 */
function resolveProvider(config) {
  return config?.EMAIL_PROVIDER === PROVIDER_CLOUDFLARE ? PROVIDER_CLOUDFLARE : PROVIDER_RESEND;
}

/**
 * 构造 HTML 模板。
 * @param {string} title
 * @param {string} content
 * @param {string} timezone
 */
function buildHtml(title, content, timezone) {
  const safe = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] || c));
  const ts = formatLocalDate(new Date(), timezone || 'UTC', 'datetime');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${safe(title)}</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 0; background-color: #f5f5f5; }
.container { max-width: 600px; margin: 0 auto; background-color: #ffffff; }
.header { background: linear-gradient(135deg, #667eea, #764ba2); padding: 30px 20px; text-align: center; }
.header h1 { color: white; margin: 0; font-size: 24px; }
.content { padding: 30px 20px; }
.highlight { background-color: #e3f2fd; padding: 15px; border-radius: 8px; margin: 20px 0; }
.footer { background-color: #f8f9fa; padding: 20px; text-align: center; color: #666; font-size: 14px; }
</style></head>
<body>
<div class="container">
  <div class="header"><h1>📅 ${safe(title)}</h1></div>
  <div class="content">
    <div class="highlight">${safe(stripMarkdown(content)).replace(/\n/g, '<br>')}</div>
    <p style="color:#666;line-height:1.6;">此邮件由订阅管理系统自动发送，请及时处理相关订阅事务。</p>
  </div>
  <div class="footer"><p>订阅管理系统 | 发送时间: ${safe(ts)}</p></div>
</div>
</body></html>`;
}

/**
 * UTF-8 字符串转 Base64（Workers 的 btoa 只接受单字节字符串）。
 * @param {string} text
 * @returns {string}
 */
function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 按 RFC 2045 要求把 Base64 内容按 76 字符折行。
 * @param {string} text
 * @param {number} [width]
 * @returns {string}
 */
function wrapBase64(text, width = 76) {
  const lines = [];
  for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
  return lines.join('\r\n');
}

/**
 * 编码邮件头中的值（非 ASCII 用 RFC 2047 encoded-word）。
 * @param {string} value
 * @returns {string}
 */
function encodeHeaderValue(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${toBase64(text)}?=`;
}

/**
 * 编码发件人显示名：ASCII 加引号，非 ASCII 用 encoded-word。
 * @param {string} name
 * @returns {string}
 */
function encodeDisplayName(name) {
  const text = String(name ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!text) return '';
  if (/^[\x20-\x7E]*$/.test(text)) return `"${text.replace(/(["\\])/g, '\\$1')}"`;
  return `=?UTF-8?B?${toBase64(text)}?=`;
}

/**
 * 拆分收件人（支持逗号/分号/空白分隔）。
 * @param {string} value
 * @returns {string[]}
 */
function splitRecipients(value) {
  return String(value ?? '')
    .split(/[,;，；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 构造 EmailMessage 所需的 RFC 5322 原始邮件（multipart/alternative）。
 * @param {{ from: string, to: string, subject: string, text: string, html: string, fromName?: string }} options
 * @returns {string}
 */
function buildRawEmail({ from, to, subject, text, html, fromName }) {
  const addressDomain = String(from).split('@')[1] || 'localhost';
  const fromHeader = fromName ? `${encodeDisplayName(fromName)} <${from}>` : String(from);
  const boundary = `----=_Part_${crypto.randomUUID()}`;

  const lines = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${addressDomain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(toBase64(text)),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(toBase64(html)),
    `--${boundary}--`,
    ''
  ];

  return lines.join('\r\n');
}

/**
 * 通过 Resend HTTP API 发送。
 * @param {{ title: string, content: string }} payload
 * @param {any} config
 */
async function sendViaResend(payload, config) {
  const fromEmail = config.EMAIL_FROM_NAME
    ? `${config.EMAIL_FROM_NAME} <${config.EMAIL_FROM}>`
    : config.EMAIL_FROM;

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: config.EMAIL_TO,
        subject: payload.title,
        html: buildHtml(payload.title, payload.content, config.TIMEZONE),
        text: stripMarkdown(payload.content)
      })
    });
    const result = await r.json().catch(() => ({}));
    return r.ok && result && result.id
      ? ok('email', result)
      : fail('email', result?.message || `HTTP ${r.status}`, result);
  } catch (err) {
    return fail('email', errorMessage(err));
  }
}

/**
 * 通过 Cloudflare Email Routing 的 send_email 绑定发送。
 * @param {{ title: string, content: string }} payload
 * @param {any} config
 * @param {any} [env]
 */
async function sendViaCloudflare(payload, config, env) {
  const binding = env?.EMAIL;
  if (!binding || typeof binding.send !== 'function') {
    return fail('email', '缺少 Cloudflare send_email 绑定（wrangler.toml 中需配置 [[send_email]] name = "EMAIL"）');
  }

  try {
    const { EmailMessage } = await import('cloudflare:email');
    const from = String(config.CF_EMAIL_FROM || '').trim();
    const recipients = splitRecipients(config.CF_EMAIL_TO);
    if (recipients.length === 0) return fail('email', '缺少 CF_EMAIL_TO');

    const html = buildHtml(payload.title, payload.content, config.TIMEZONE);
    const text = stripMarkdown(payload.content);
    const delivered = [];
    const failures = [];

    // EmailMessage 的 to 只接受单个地址，多收件人逐个发送
    for (const recipient of recipients) {
      try {
        const raw = buildRawEmail({
          from,
          to: recipient,
          subject: payload.title,
          text,
          html,
          fromName: config.EMAIL_FROM_NAME
        });
        await binding.send(new EmailMessage(from, recipient, raw));
        delivered.push(recipient);
      } catch (err) {
        failures.push(`${recipient}: ${errorMessage(err)}`);
      }
    }

    if (failures.length > 0) {
      return fail('email', failures.join('; '), { provider: PROVIDER_CLOUDFLARE, delivered });
    }
    return ok('email', { provider: PROVIDER_CLOUDFLARE, to: delivered });
  } catch (err) {
    return fail('email', errorMessage(err));
  }
}

/** @type {import('./channel.js').Channel} */
export const emailChannel = {
  name: 'email',

  validateConfig(config) {
    if (resolveProvider(config) === PROVIDER_CLOUDFLARE) {
      if (!config.CF_EMAIL_FROM) return { ok: false, error: '缺少 CF_EMAIL_FROM' };
      if (!config.CF_EMAIL_TO) return { ok: false, error: '缺少 CF_EMAIL_TO' };
      return { ok: true };
    }
    if (!config.RESEND_API_KEY) return { ok: false, error: '缺少 RESEND_API_KEY' };
    if (!config.EMAIL_FROM) return { ok: false, error: '缺少 EMAIL_FROM' };
    if (!config.EMAIL_TO) return { ok: false, error: '缺少 EMAIL_TO' };
    return { ok: true };
  },

  async send(payload, config, env) {
    const v = emailChannel.validateConfig(config);
    if (!v.ok) return fail('email', v.error || '配置无效');

    return resolveProvider(config) === PROVIDER_CLOUDFLARE
      ? sendViaCloudflare(payload, config, env)
      : sendViaResend(payload, config);
  },

  async test(config, env) {
    return emailChannel.send(
      { title: '订阅管理 - 测试通知', content: '这是一条邮件测试通知。' },
      config,
      env
    );
  }
};

/** @deprecated 旧版兼容函数 */
export async function sendEmailNotification(title, content, config, env) {
  const r = await emailChannel.send({ title, content }, config, env);
  if (!r.success) console.error('[Email]', r.error);
  return r.success;
}
