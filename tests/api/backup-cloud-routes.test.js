// @ts-check
/**
 * 云端备份路由测试
 *
 * 覆盖：
 * - 鉴权
 * - 状态接口不下发密码/密钥
 * - 配置保存后 *_CONFIGURED 标记
 * - 测试连接 / 立即备份 / 文件列表 / 恢复
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';

const WEBDAV_BASE = 'https://dav.example.com/dav';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((key) => env.SUBSCRIPTIONS_KV.delete(key.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'test-jwt-secret',
      TIMEZONE: 'Asia/Shanghai',
      WEBDAV_URL: WEBDAV_BASE,
      WEBDAV_USERNAME: 'davuser',
      WEBDAV_PASSWORD: 'super-secret-password',
      WEBDAV_PATH: 'SubsTracker',
      BACKUP_PROVIDER: 'webdav',
      BACKUP_RETENTION: 5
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

function installFetchMock() {
  const calls = [];
  const mock = vi.fn(async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method });
    if (method === 'MKCOL') return new Response('', { status: 201 });
    if (method === 'PUT') return new Response('', { status: 201 });
    if (method === 'PROPFIND') {
      return new Response(
        '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">' +
          '<d:response><d:href>/dav/SubsTracker/substracker-backup-20261203-030000.json</d:href>' +
          '<d:propstat><d:prop><d:getcontentlength>321</d:getcontentlength>' +
          '<d:getlastmodified>Thu, 03 Dec 2026 03:00:00 GMT</d:getlastmodified>' +
          '<d:resourcetype/></d:prop></d:propstat></d:response></d:multistatus>',
        { status: 207 }
      );
    }
    if (method === 'DELETE') return new Response('', { status: 204 });
    return new Response('', { status: 200 });
  });
  vi.stubGlobal('fetch', mock);
  return { calls };
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('云端备份路由', () => {
  it('未登录 → 401', async () => {
    const res = await app.request('/api/backup/cloud/status', {}, env);
    expect(res.status).toBe(401);
  });

  it('状态接口不下发密码，只给已配置标记', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/backup/cloud/status', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);

    const text = await res.text();
    expect(text).not.toContain('super-secret-password');

    const payload = JSON.parse(text);
    expect(payload.success).toBe(true);
    expect(payload.data.provider).toBe('webdav');
    expect(payload.data.webdav.passwordConfigured).toBe(true);
    expect(payload.data.webdav.username).toBe('davuser');
    expect(payload.data.s3.secretConfigured).toBe(false);
  });

  it('保存配置时新字段生效，GET 配置不回显密钥', async () => {
    const cookie = await loginCookie();
    const save = await app.request(
      '/api/config',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          ADMIN_USERNAME: 'admin',
          BACKUP_ENABLED: true,
          BACKUP_PROVIDER: 's3',
          BACKUP_SCHEDULE: 'daily',
          BACKUP_HOUR: 4,
          BACKUP_WEEKLY_DAY: 2,
          BACKUP_RETENTION: 10,
          S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
          S3_BUCKET: 'backup',
          S3_REGION: 'auto',
          S3_ACCESS_KEY_ID: 'AKIDEXAMPLE',
          S3_SECRET_ACCESS_KEY: 'new-secret-key',
          S3_PREFIX: 'SubsTracker',
          S3_FORCE_PATH_STYLE: true,
          WEBDAV_PASSWORD: ''
        })
      },
      env
    );
    expect(save.status).toBe(200);

    const res = await app.request('/api/config', { headers: { Cookie: cookie } }, env);
    const config = await res.json();

    expect(config.BACKUP_PROVIDER).toBe('s3');
    expect(config.BACKUP_SCHEDULE).toBe('daily');
    expect(config.BACKUP_HOUR).toBe(4);
    expect(config.BACKUP_RETENTION).toBe(10);
    expect(config.S3_SECRET_ACCESS_KEY).toBe('');
    expect(config.S3_SECRET_ACCESS_KEY_CONFIGURED).toBe(true);
    // 原有 WebDAV 密码留空 → 保留
    expect(config.WEBDAV_PASSWORD_CONFIGURED).toBe(true);
  });

  it('测试连接：配置缺失 → 400 并给出可读提示', async () => {
    const cookie = await loginCookie();
    installFetchMock();
    const res = await app.request(
      '/api/backup/cloud/test',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ overrides: { WEBDAV_URL: '', WEBDAV_PASSWORD: '' } })
      },
      env
    );
    // 空值被忽略 → 回落到已保存配置，所以这里应成功
    expect(res.status).toBe(200);

    await clearKv();
    const cookie2 = await loginCookie();
    await env.SUBSCRIPTIONS_KV.put(
      'config',
      JSON.stringify({
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'password',
        JWT_SECRET: 'test-jwt-secret'
      })
    );
    const res2 = await app.request(
      '/api/backup/cloud/test',
      { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie2 }, body: '{}' },
      env
    );
    expect(res2.status).toBe(400);
    const body = await res2.json();
    expect(body.message).toMatch(/WebDAV/);
  });

  it('立即备份返回文件名，并写入状态', async () => {
    const cookie = await loginCookie();
    const { calls } = installFetchMock();

    const res = await app.request(
      '/api/backup/cloud/run',
      { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.file).toMatch(/^substracker-backup-\d{8}-\d{6}\.json$/);
    expect(calls.some((call) => call.method === 'PUT')).toBe(true);

    const status = await app.request('/api/backup/cloud/status', { headers: { Cookie: cookie } }, env);
    const statusBody = await status.json();
    expect(statusBody.data.lastRun.status).toBe('success');
  });

  it('备份列表返回远端文件名', async () => {
    const cookie = await loginCookie();
    installFetchMock();
    const res = await app.request('/api/backup/cloud/files', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data[0].name).toBe('substracker-backup-20261203-030000.json');
    expect(body.data[0].size).toBe(321);
  });

  it('恢复接口：缺 file → 400；文件不存在 → 404', async () => {
    const cookie = await loginCookie();
    installFetchMock();

    const missing = await app.request(
      '/api/backup/cloud/restore',
      { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' },
      env
    );
    expect(missing.status).toBe(400);

    const notFound = await app.request(
      '/api/backup/cloud/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ file: 'substracker-backup-20250101-000000.json' })
      },
      env
    );
    expect(notFound.status).toBe(404);
  });
});
