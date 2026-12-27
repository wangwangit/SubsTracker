// @ts-check
/**
 * 只读 iCal (.ics) 订阅日历源
 *
 * 路由：GET / HEAD /api/calendar/:token.ics（也兼容不带 .ics 后缀）
 * 鉴权：独立 CALENDAR_TOKEN 常量时间校验，无需浏览器登录 Cookie。
 */
import { constantTimeEqual } from '../../core/auth.js';
import { getAllSubscriptions } from '../../data/subscriptions.js';
import { getTimezoneDateParts } from '../../core/time.js';
import { formatAmount } from '../../core/currency-format.js';

const encoder = new TextEncoder();

/**
 * 转义 RFC 5545 TEXT 字段特殊字符
 * @param {string} value
 * @returns {string}
 */
function escapeIcsText(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/**
 * 按 UTF-8 字节长度（<= 75 字节）折叠 RFC 5545 内容行，避免截断多字节字符
 * @param {string} line
 * @returns {string}
 */
function foldIcsLine(line) {
  if (encoder.encode(line).length <= 75) return line;
  const parts = [];
  let current = '';
  let currentBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (current && currentBytes + chBytes > limit) {
      parts.push(current);
      current = ' ' + ch;
      currentBytes = 1 + chBytes;
      limit = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) parts.push(current);
  return parts.join('\r\n');
}

/**
 * 格式化 UTC 时间戳为 YYYYMMDDTHHMMSSZ
 * @param {Date} date
 * @returns {string}
 */
function formatUtcStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
}

/**
 * 格式化自然日为 YYYYMMDD
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {string}
 */
function formatDateToken(year, month, day) {
  return String(year) + String(month).padStart(2, '0') + String(day).padStart(2, '0');
}

/**
 * @param {any} sub
 * @returns {string}
 */
function formatPeriodText(sub) {
  const val = Number(sub?.periodValue) || 1;
  const unit = sub?.periodUnit || 'month';
  if (unit === 'month' && val === 3) return '每季度';
  if (unit === 'month' && val === 6) return '每半年';
  const map = { day: '天', month: '个月', year: '年' };
  return `每 ${val} ${map[unit] || unit}`;
}

/**
 * @param {string} rawUrl
 * @returns {string}
 */
function safeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return '';
  }
  return '';
}

/**
 * 将活跃订阅列表序列化为 RFC 5545 .ics 字符串
 * @param {Array<any>} subscriptions
 * @param {string} timezone
 * @param {Date} [now]
 * @returns {string}
 */
export function buildIcsCalendar(subscriptions, timezone, now = new Date()) {
  const tz = timezone || 'Asia/Shanghai';
  const dtStamp = formatUtcStamp(now);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SubsTracker//Subscription Calendar//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:' + escapeIcsText('SubsTracker 订阅到期日历'),
    'X-WR-TIMEZONE:' + escapeIcsText(tz)
  ];

  const activeSubs = (Array.isArray(subscriptions) ? subscriptions : []).filter(
    (sub) => sub && sub.isActive !== false && sub.expiryDate
  );

  for (const sub of activeSubs) {
    const expiry = new Date(sub.expiryDate);
    if (Number.isNaN(expiry.getTime())) continue;
    const parts = getTimezoneDateParts(expiry, tz);
    if (!parts) continue;

    const dtStart = formatDateToken(parts.year, parts.month, parts.day);
    const nextDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const dtEnd = formatDateToken(
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate()
    );

    const amountStr = formatAmount(sub.amount, sub.currency || 'CNY');
    const summaryRaw = amountStr
      ? `[到期] ${sub.name} (${amountStr})`
      : `[到期] ${sub.name}`;

    const descLines = [
      `类型: ${sub.customType || '其他'}`,
      `周期: ${formatPeriodText(sub)}`,
      `续订方式: ${sub.autoRenew !== false ? '自动续订' : '需手动续订'}`
    ];
    if (amountStr) descLines.push(`金额: ${amountStr}`);
    if (sub.category) descLines.push(`分类: ${sub.category}`);
    if (sub.notes) descLines.push(`备注: ${sub.notes}`);
    const cleanUrl = safeHttpUrl(sub.url);
    if (cleanUrl) descLines.push(`管理链接: ${cleanUrl}`);

    const uid = String(sub.id || crypto.randomUUID()).replace(/[^A-Za-z0-9_.-]/g, '_');

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:sub-${uid}@substracker`);
    lines.push(`DTSTAMP:${dtStamp}`);
    lines.push(`DTSTART;VALUE=DATE:${dtStart}`);
    lines.push(`DTEND;VALUE=DATE:${dtEnd}`);
    lines.push(`SUMMARY:${escapeIcsText(summaryRaw)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(descLines.join('\n'))}`);
    if (cleanUrl) {
      lines.push(`URL:${cleanUrl}`);
    }
    lines.push('BEGIN:VALARM');
    lines.push('ACTION:DISPLAY');
    lines.push('TRIGGER:-P1D');
    lines.push(`DESCRIPTION:${escapeIcsText(`${sub.name} 明天到期`)}`);
    lines.push('END:VALARM');
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

/**
 * 处理 /api/calendar/:token.ics 请求
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {any} config
 * @param {URL} url
 * @returns {Promise<Response | null>}
 */
export async function handleCalendarFeed(request, env, config, url) {
  const path = url.pathname.slice(4);
  if (!path.startsWith('/calendar/')) return null;

  const rest = path.slice('/calendar/'.length);
  const rawSeg = rest.split('/')[0] || '';
  if (!rawSeg) return null;

  let decoded = rawSeg;
  try {
    decoded = decodeURIComponent(rawSeg);
  } catch {
    decoded = rawSeg;
  }
  const providedToken = decoded.replace(/\.ics$/i, '').trim();

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD'
      }
    });
  }

  const expectedToken = typeof config?.CALENDAR_TOKEN === 'string'
    ? config.CALENDAR_TOKEN.trim()
    : '';
  if (!expectedToken) {
    return new Response('日历订阅未启用，请在后台生成并保存日历令牌', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  const ok = providedToken ? await constantTimeEqual(providedToken, expectedToken) : false;
  if (!ok) {
    return new Response('未授权访问', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  const subscriptions = await getAllSubscriptions(env);
  const timezone = (config && config.TIMEZONE) || 'Asia/Shanghai';
  const ics = buildIcsCalendar(subscriptions, timezone);

  const headers = {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'inline; filename="substracker.ics"',
    'Cache-Control': 'no-store'
  };
  return new Response(request.method === 'HEAD' ? null : ics, { status: 200, headers });
}
