// @ts-check
/**
 * 只读 iCal (.ics) 日历订阅源与 CALENDAR_TOKEN 脱敏测试
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function seedConfig(calendarToken = '') {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'cal-test-secret',
      TIMEZONE: 'Asia/Shanghai',
      DISPLAY_CURRENCY: 'USD',
      CALENDAR_TOKEN: calendarToken
    })
  );
}

async function loginCookie() {
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(clearKv);

describe('GET /api/calendar/:token.ics', () => {
  it('未配置 CALENDAR_TOKEN 返回 403', async () => {
    await seedConfig('');
    const res = await app.request('/api/calendar/any-token.ics', {}, env);
    expect(res.status).toBe(403);
  });

  it('令牌错误返回 401，非 GET/HEAD 返回 405', async () => {
    await seedConfig('secret-cal-token-123');
    const bad = await app.request('/api/calendar/wrong-token.ics', {}, env);
    expect(bad.status).toBe(401);

    const post = await app.request('/api/calendar/secret-cal-token-123.ics', { method: 'POST' }, env);
    expect(post.status).toBe(405);
  });

  it('合法令牌返回 RFC 5545 日历，仅含启用订阅并转义特殊字符与 URL', async () => {
    await seedConfig('secret-cal-token-123');
    await subRepo.save(env, {
      id: 'sub-1',
      name: 'Cloud;Plan,Pro',
      isActive: true,
      autoRenew: false,
      expiryDate: '2026-10-14T16:00:00.000Z', // 北京时间 2026-10-15
      periodValue: 1,
      periodUnit: 'year',
      amount: 99,
      currency: 'USD',
      url: 'https://example.com/renew',
      notes: 'line1\nline2'
    });
    await subRepo.save(env, {
      id: 'sub-disabled',
      name: 'ShouldHide',
      isActive: false,
      expiryDate: '2026-10-20T00:00:00.000Z'
    });

    const headRes = await app.request('/api/calendar/secret-cal-token-123.ics', { method: 'HEAD' }, env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Content-Type')).toContain('text/calendar');

    const res = await app.request('/api/calendar/secret-cal-token-123.ics', {}, env);
    expect(res.status).toBe(200);
    const ics = await res.text();
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('BEGIN:VCALENDAR');
    expect(unfolded).toContain('DTSTART;VALUE=DATE:20261015');
    expect(unfolded).toContain('DTEND;VALUE=DATE:20261016');
    expect(unfolded).toContain('SUMMARY:[到期] Cloud\\;Plan\\,Pro ($99.00)');
    expect(unfolded).toContain('URL:https://example.com/renew');
    expect(unfolded).toContain('BEGIN:VALARM');
    expect(unfolded).toContain('TRIGGER:-P1D');
    expect(unfolded).not.toContain('ShouldHide');
    expect(unfolded).toContain('END:VCALENDAR');
  });

  it('CALENDAR_TOKEN 在 GET /api/config 和默认 /api/backup 中脱敏', async () => {
    await seedConfig('secret-cal-token-123');
    const cookie = await loginCookie();

    const cfgRes = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    const cfg = await cfgRes.json();
    expect(cfg.CALENDAR_TOKEN).toBe('');
    expect(cfg.CALENDAR_TOKEN_CONFIGURED).toBe(true);
    expect(cfg.DISPLAY_CURRENCY).toBe('USD');

    const backupRes = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    const backup = await backupRes.json();
    expect(backup.config.CALENDAR_TOKEN).toBe('');
    expect(backup.config.DISPLAY_CURRENCY).toBe('USD');
  });
});
