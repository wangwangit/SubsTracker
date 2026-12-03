// @ts-check
/**
 * 备份 / 恢复 API 测试
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import app from '../../src/app.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import * as remindersRepo from '../../src/data/reminders.repo.js';
import { getConfig } from '../../src/data/config.js';
import { putKVJson } from '../../src/data/kv.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie(extra = {}) {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'test-jwt-secret',
      TG_BOT_TOKEN: 'secret-token-value',
      TG_CHAT_ID: '12345',
      TIMEZONE: 'Asia/Shanghai',
      ...extra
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

describe('GET /api/backup', () => {
  it('未授权 → 401', async () => {
    const res = await app.request('/api/backup', {}, env);
    expect(res.status).toBe(401);
  });

  it('默认导出不含密钥，含订阅与规则', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 's1',
      name: 'Netflix',
      expiryDate: '2026-08-01T00:00:00.000Z',
      isActive: true,
      reminderValue: 7,
      reminderUnit: 'day'
    });
    await remindersRepo.replaceForSubscription(env, 's1', [
      remindersRepo.normalizeRule({ type: 'before_expiry', value: 30, unit: 'days' })
    ]);
    await putKVJson(env, 'categories', ['视频']);

    const res = await app.request('/api/backup', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const backup = await res.json();
    expect(backup.format).toBe('substracker-backup');
    expect(backup.includeSecrets).toBe(false);
    expect(backup.config.TG_BOT_TOKEN).toBe('');
    expect(backup.config.JWT_SECRET).toBeUndefined();
    expect(backup.config.ADMIN_PASSWORD).toBeUndefined();
    expect(backup.config.TG_CHAT_ID).toBe('12345');
    expect(backup.subscriptions).toHaveLength(1);
    expect(backup.subscriptions[0].name).toBe('Netflix');
    expect(backup.reminderRules.s1[0].value).toBe(30);
    expect(backup.categories).toContain('视频');
  });

  it('includeSecrets=1 且未设本地密码 → 400', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/backup?includeSecrets=1', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toMatch(/本地备份加密密码/);
  });

  it('includeSecrets=1 且设了本地密码 → 导出加密信封', async () => {
    const cookie = await loginCookie({ LOCAL_BACKUP_ENCRYPT_PASSWORD: 'local-pass-123' });
    const res = await app.request('/api/backup?includeSecrets=1', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const envelope = await res.json();
    expect(envelope.format).toBe('substracker-backup-encrypted');

    const { decryptBackupText } = await import('../../src/services/backup/crypto.js');
    const plain = await decryptBackupText(envelope, 'local-pass-123');
    const backup = JSON.parse(plain);
    expect(backup.includeSecrets).toBe(true);
    expect(backup.config.TG_BOT_TOKEN).toBe('secret-token-value');
    expect(backup.config.JWT_SECRET).toBeUndefined();
    expect(backup.config.WEBDAV_PASSWORD).toBeUndefined();
  });
});

describe('POST /api/restore', () => {
  it('合并导入订阅与规则', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'keep-me',
      name: 'Keep',
      expiryDate: '2026-09-01T00:00:00.000Z',
      isActive: true
    });

    const backup = {
      format: 'substracker-backup',
      version: 1,
      config: { TIMEZONE: 'Asia/Tokyo', TG_CHAT_ID: '999' },
      categories: ['工具'],
      subscriptions: [
        {
          id: 'new-1',
          name: 'Imported',
          expiryDate: '2026-10-01T00:00:00.000Z',
          isActive: true
        }
      ],
      reminderRules: {
        'new-1': [{ type: 'before_expiry', value: 5, unit: 'days', isEnabled: true }]
      }
    };

    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'merge', includeSecrets: false })
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    const all = await subRepo.listAll(env);
    expect(all.map((s) => s.id).sort()).toEqual(['keep-me', 'new-1']);
    const rules = await remindersRepo.listForSubscription(env, 'new-1');
    expect(rules[0].value).toBe(5);

    const cfg = await getConfig(env);
    expect(cfg.TIMEZONE).toBe('Asia/Tokyo');
    expect(cfg.TG_CHAT_ID).toBe('999');
    // 未请求 includeSecrets 时不应清空已有 token
    expect(cfg.TG_BOT_TOKEN).toBe('secret-token-value');
    expect(cfg.JWT_SECRET).toBe('test-jwt-secret');
  });

  it('数据范围不写配置，即使备份里带了 config', async () => {
    const cookie = await loginCookie();
    const backup = {
      format: 'substracker-backup',
      version: 1,
      scope: 'data',
      includeSecrets: true,
      config: { TIMEZONE: 'Asia/Tokyo', TG_BOT_TOKEN: 'leaked-token' },
      subscriptions: [
        { id: 'd1', name: 'DataOnly', expiryDate: '2026-11-01T00:00:00.000Z', isActive: true }
      ],
      reminderRules: {}
    };
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'merge' })
      },
      env
    );
    expect(res.status).toBe(200);
    const cfg = await getConfig(env);
    expect(cfg.TIMEZONE).toBe('Asia/Shanghai');
    expect(cfg.TG_BOT_TOKEN).toBe('secret-token-value');
  });

  it('覆盖模式删除旧订阅', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, {
      id: 'old',
      name: 'Old',
      expiryDate: '2026-01-01T00:00:00.000Z',
      isActive: true
    });
    await remindersRepo.replaceForSubscription(env, 'old', [
      remindersRepo.normalizeRule({ type: 'on_expiry', value: 0, unit: 'days' })
    ]);

    const backup = {
      format: 'substracker-backup',
      version: 1,
      subscriptions: [
        { id: 'only', name: 'Only', expiryDate: '2026-12-01T00:00:00.000Z', isActive: true }
      ],
      reminderRules: {}
    };

    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup, mode: 'replace' })
      },
      env
    );
    expect(res.status).toBe(200);
    const all = await subRepo.listAll(env);
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('only');
    const oldRules = await remindersRepo.listForSubscription(env, 'old');
    expect(oldRules).toHaveLength(0);
  });

  it('非法备份 → 400', async () => {
    const cookie = await loginCookie();
    const res = await app.request(
      '/api/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ backup: { format: 'other', subscriptions: [] } })
      },
      env
    );
    expect(res.status).toBe(400);
  });
});
