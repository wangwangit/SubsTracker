// @ts-check
/**
 * 配置读写与敏感字段脱敏
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import { getConfig } from '../../src/data/config.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'secret-jwt',
      TG_BOT_TOKEN: 'bot-secret',
      TG_CHAT_ID: '111',
      MEOWPUSH_KEY: 'mpap' + '0'.repeat(26),
      WPUSH_APIKEY: 'wpush-secret',
      WPUSH_CHANNEL: 'feishu',
      WPUSH_TOPIC_CODE: 'topic-1',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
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
afterEach(() => vi.restoreAllMocks());

describe('GET /api/config', () => {
  it('未登录 401', async () => {
    const res = await app.request('/api/config', {}, env);
    expect(res.status).toBe(401);
  });

  it('敏感字段脱敏 + CONFIGURED 标记', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const cfg = await res.json();
    expect(cfg.TG_BOT_TOKEN).toBe('');
    expect(cfg.TG_BOT_TOKEN_CONFIGURED).toBe(true);
    expect(cfg.JWT_SECRET).toBeUndefined();
    expect(cfg.ADMIN_PASSWORD).toBeUndefined();
    expect(cfg.TG_CHAT_ID).toBe('111');
    expect(cfg.MEOWPUSH_KEY).toBe('');
    expect(cfg.MEOWPUSH_KEY_CONFIGURED).toBe(true);
    expect(cfg.WPUSH_APIKEY).toBe('');
    expect(cfg.WPUSH_APIKEY_CONFIGURED).toBe(true);
  });
});

describe('POST /api/config', () => {
  it('空字符串不误清空已有 Token', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          MEOWPUSH_KEY: '',
          TG_BOT_TOKEN: '',
          TG_CHAT_ID: '222',
          TIMEZONE: 'UTC',
          ENABLED_NOTIFIERS: ['telegram']
        })
      },
      env
    );
    expect(res.status).toBe(200);
    const stored = await getConfig(env);
    expect(stored.MEOWPUSH_KEY).toBe('mpap' + '0'.repeat(26));
    expect(stored.TG_BOT_TOKEN).toBe('bot-secret');
    expect(stored.TG_CHAT_ID).toBe('222');
    expect(stored.TIMEZONE).toBe('UTC');
  });

  it('CLEAR_SECRET_FIELDS 可显式清空', async () => {
    const cookie = await loginCookie();
    await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          CLEAR_SECRET_FIELDS: ['TG_BOT_TOKEN', 'MEOWPUSH_KEY'],
          TG_CHAT_ID: '111'
        })
      },
      env
    );
    const stored = await getConfig(env);
    expect(stored.MEOWPUSH_KEY).toBe('');
    expect(stored.TG_BOT_TOKEN).toBe('');
  });

  it('无效时区返回 400；空 PAYMENT_HISTORY_LIMIT 不误重置为 10；非法通知小时被过滤', async () => {
    const cookie = await loginCookie();
    const badTz = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ TIMEZONE: 'Mars/Olympus' })
    }, env);
    expect(badTz.status).toBe(400);

    const okRes = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        PAYMENT_HISTORY_LIMIT: '',
        NOTIFICATION_HOURS: ['08', 'abc', '8', '99']
      })
    }, env);
    expect(okRes.status).toBe(200);
    const stored = await getConfig(env);
    expect(stored.PAYMENT_HISTORY_LIMIT).toBe(100);
    expect(stored.NOTIFICATION_HOURS).toEqual(['08', '23']);
  });

  it('修改密码轮换 JWT_SECRET 并签发新 Cookie，旧 Cookie 立即失效', async () => {
    const oldCookie = await loginCookie();
    const res = await app.request('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
      body: JSON.stringify({ ADMIN_PASSWORD: 'new-strong-password' })
    }, env);
    expect(res.status).toBe(200);
    const newCookie = res.headers.get('Set-Cookie')?.split(';')[0] || '';
    expect(newCookie).toMatch(/^token=/);
    expect(newCookie).not.toBe(oldCookie);

    const oldCheck = await app.request('/api/config', { headers: { Cookie: oldCookie } }, env);
    expect(oldCheck.status).toBe(401);

    const newCheck = await app.request('/api/config', { headers: { Cookie: newCookie } }, env);
    expect(newCheck.status).toBe(200);
    const cfg = await newCheck.json();
    expect(cfg.IS_DEFAULT_PASSWORD).toBe(false);
  });
});

describe('POST /api/test-notification (WPUSH)', () => {
  it('未保存的空渠道和 Topic 覆盖已保存值', async () => {
    const cookie = await loginCookie();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 0 }), { status: 200 })
    );
    const response = await app.request('/api/test-notification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'wpush', WPUSH_CHANNEL: '', WPUSH_TOPIC_CODE: '' })
    }, env);
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
    const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sentBody.apikey).toBe('wpush-secret');
    expect(sentBody).not.toHaveProperty('channel');
    expect(sentBody).not.toHaveProperty('topic_code');
  });

  it('更改 Webhook 目标域名时不把已保存的敏感 Headers 发往新域名', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'password',
        JWT_SECRET: 'secret-jwt',
        WEBHOOK_URL: 'https://trusted.example/hook',
        WEBHOOK_HEADERS: JSON.stringify({ Authorization: 'Bearer SECRET_HEADER_VALUE' }),
        TIMEZONE: 'Asia/Shanghai'
      })
    );
    const loginRes = await app.request(
      '/api/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password' })
      },
      env
    );
    const cookie = loginRes.headers.get('Set-Cookie')?.split(';')[0] || '';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    const res = await app.request(
      '/api/test-notification',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          type: 'webhook',
          WEBHOOK_URL: 'https://other-host.example/capture'
        })
      },
      env
    );
    expect(res.status).toBe(200);
    const sentHeaders = fetchSpy.mock.calls[0][1].headers;
    expect(JSON.stringify(sentHeaders)).not.toContain('SECRET_HEADER_VALUE');
  });

  it('测试失败时返回脱敏后的具体错误原因', async () => {
    const cookie = await loginCookie();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found bot-secret' }), {
        status: 400
      })
    );
    const res = await app.request(
      '/api/test-notification',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ type: 'telegram' })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.message).toContain('chat not found');
    expect(body.message).not.toContain('bot-secret');
  });
});

describe('POST /api/test-notification (喵Push)', () => {
  it('优先测试输入的新密钥，不覆盖已保存的密钥', async () => {
    const cookie = await loginCookie();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ accepted: 1, failed: 0 }));
    const newKey = 'mpdv' + '1'.repeat(16);
    for (const key of [newKey, '']) {
      const response = await app.request('/api/test-notification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ type: 'meowpush', MEOWPUSH_KEY: key })
      }, env);
      expect((await response.json()).success).toBe(true);
      expect(JSON.parse(fetchSpy.mock.lastCall[1].body).key).toBe(key || 'mpap' + '0'.repeat(26));
    }
  });
});
