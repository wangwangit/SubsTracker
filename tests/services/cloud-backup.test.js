// @ts-check
/**
 * 云端备份（WebDAV / S3）测试
 *
 * 用 vi.stubGlobal 模拟 fetch，直接覆盖协议细节：
 * - WebDAV：MKCOL / PUT / PROPFIND / DELETE 的路径与 Basic Auth
 * - S3：path-style 地址、SigV4 头部、payload hash
 * - 编排：载荷脱敏、保留份数、定时判断、远端恢复
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import * as subRepo from '../../src/data/subscriptions.repo.js';
import { putKVJson } from '../../src/data/kv.js';
import * as webdav from '../../src/services/backup/webdav.js';
import * as s3 from '../../src/services/backup/s3.js';
import {
  listCloudBackups,
  maybeRunScheduledBackup,
  restoreFromCloudBackup,
  runCloudBackup,
  testCloudBackupTarget
} from '../../src/services/backup/cloud.js';

const WEBDAV_BASE = 'https://dav.example.com/dav';

function webdavConfig(overrides = {}) {
  return webdav.normalizeWebdavConfig({
    url: WEBDAV_BASE,
    username: 'davuser',
    password: 'davpass',
    remotePath: 'SubsTracker',
    ...overrides
  });
}

function s3Config(overrides = {}) {
  return s3.normalizeS3Config({
    endpoint: 'https://acc.r2.cloudflarestorage.com',
    bucket: 'backup',
    region: 'auto',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLE',
    prefix: 'SubsTracker',
    forcePathStyle: true,
    ...overrides
  });
}

function propfindXml(files) {
  const responses = files
    .map(
      (file) =>
        '<d:response><d:href>' +
        encodeURI(file.href) +
        '</d:href><d:propstat><d:prop><d:getcontentlength>' +
        file.size +
        '</d:getcontentlength><d:getlastmodified>' +
        file.modified +
        '</d:getlastmodified><d:resourcetype/></d:prop></d:propstat></d:response>'
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">' +
    responses +
    '</d:multistatus>'
  );
}

/** 默认 mock：按 method 返回成功，并记录所有请求 */
function installFetchMock(handlers = {}) {
  const calls = [];
  const mock = vi.fn(async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    calls.push({ url: String(url), method, headers, body: init.body });

    if (handlers[method]) return handlers[method]({ url: String(url), headers, body: init.body, calls });
    if (method === 'MKCOL') return new Response('', { status: 201 });
    if (method === 'PUT') return new Response('', { status: 201 });
    if (method === 'PROPFIND') return new Response(propfindXml([]), { status: 207 });
    if (method === 'DELETE') return new Response('', { status: 204 });
    if (method === 'GET') return new Response('{}', { status: 200 });
    return new Response('', { status: 200 });
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

async function seedConfig(overrides = {}) {
  await putKVJson(env, 'config', {
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'password',
    JWT_SECRET: 'test-jwt-secret',
    TIMEZONE: 'Asia/Shanghai',
    TG_BOT_TOKEN: 'super-secret-token',
    WEBDAV_URL: WEBDAV_BASE,
    WEBDAV_USERNAME: 'davuser',
    WEBDAV_PASSWORD: 'davpass',
    WEBDAV_PATH: 'SubsTracker',
    S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
    S3_BUCKET: 'backup',
    S3_REGION: 'auto',
    S3_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    S3_SECRET_ACCESS_KEY: 'SECRETEXAMPLE',
    S3_PREFIX: 'SubsTracker',
    S3_FORCE_PATH_STYLE: true,
    BACKUP_PROVIDER: 'webdav',
    BACKUP_RETENTION: 2,
    ...overrides
  });
}

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((key) => env.SUBSCRIPTIONS_KV.delete(key.name)));
}

beforeEach(async () => {
  await clearKv();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WebDAV 客户端', () => {
  it('缺地址/密码时给出明确的 400 错误', () => {
    expect(() => webdav.normalizeWebdavConfig({ url: '', username: 'u', password: 'p' })).toThrow(
      /WebDAV 服务器地址/
    );
    expect(() =>
      webdav.normalizeWebdavConfig({ url: WEBDAV_BASE, username: 'u', password: '' })
    ).toThrow(/WebDAV 密码/);
    expect(() =>
      webdav.normalizeWebdavConfig({ url: 'ftp://x.example.com', username: 'u', password: 'p' })
    ).toThrow(/http/);
  });

  it('上传前逐级 MKCOL，PUT 带 Basic Auth 且路径正确', async () => {
    const { calls } = installFetchMock({
      PROPFIND: () => new Response(propfindXml([]), { status: 207 })
    });
    const config = webdavConfig({ remotePath: 'Backups/SubsTracker' });
    const url = await webdav.putFile(config, 'substracker-backup-20261203-030000.json', '{"a":1}');

    const mkcols = calls.filter((call) => call.method === 'MKCOL');
    expect(mkcols.map((call) => new URL(call.url).pathname)).toEqual([
      '/dav/Backups',
      '/dav/Backups/SubsTracker'
    ]);

    const put = calls.find((call) => call.method === 'PUT');
    expect(new URL(put.url).pathname).toBe('/dav/Backups/SubsTracker/substracker-backup-20261203-030000.json');
    expect(put.headers.get('Authorization')).toBe('Basic ' + btoa('davuser:davpass'));
    expect(put.headers.get('Content-Type')).toContain('application/json');
    expect(url).toBe(
      WEBDAV_BASE + '/Backups/SubsTracker/substracker-backup-20261203-030000.json'
    );
  });

  it('PROPFIND 解析：忽略目录与跨站 href，保留文件大小', async () => {
    installFetchMock({
      PROPFIND: () =>
        new Response(
          propfindXml([
            { href: '/dav/SubsTracker/', size: 0, modified: 'Mon, 01 Dec 2026 00:00:00 GMT' },
            {
              href: '/dav/SubsTracker/substracker-backup-20261201-030000.json',
              size: 2048,
              modified: 'Mon, 01 Dec 2026 03:00:00 GMT'
            },
            { href: 'https://evil.example.com/steal.json', size: 1, modified: 'x' }
          ]),
          { status: 207 }
        )
    });

    const files = await webdav.listFiles(webdavConfig());
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('substracker-backup-20261201-030000.json');
    expect(files[0].size).toBe(2048);
    expect(files[0].url).toContain('/dav/SubsTracker/substracker-backup-20261201-030000.json');
  });
});

describe('S3 客户端', () => {
  it('校验必填项', () => {
    expect(() => s3.normalizeS3Config({ endpoint: '', bucket: 'b' })).toThrow(/Endpoint/);
    expect(() => s3.normalizeS3Config({ endpoint: 'https://e.com', bucket: '' })).toThrow(/桶名称/);
    expect(() =>
      s3.normalizeS3Config({ endpoint: 'https://e.com', bucket: 'bucket/sub/dir' })
    ).toThrow(/桶名称不能包含/);
    expect(() =>
      s3.normalizeS3Config({ endpoint: 'https://e.com', bucket: 'b', accessKeyId: 'a', secretAccessKey: '' })
    ).toThrow(/Secret/);
  });

  it('path-style PUT：URL 落在 bucket/prefix 下，带 SigV4 头且 payload hash 正确', async () => {
    const { calls } = installFetchMock();
    const body = '{"hello":"s3"}';
    await s3.putObject(s3Config(), 'substracker-backup-20261203-030000.json', body);

    const put = calls.find((call) => call.method === 'PUT');
    const target = new URL(put.url);
    expect(target.pathname).toBe('/backup/SubsTracker/substracker-backup-20261203-030000.json');

    const auth = put.headers.get('Authorization') || '';
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const expectedHash = Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    expect(put.headers.get('x-amz-content-sha256')).toBe(expectedHash);
    expect(put.headers.get('x-amz-date')).toMatch(/^\d{8}T\d{6}Z$/);
  });

  it('virtual-hosted 寻址把 bucket 放进域名', async () => {
    const { calls } = installFetchMock();
    await s3.putObject(
      s3Config({ endpoint: 'https://s3.example.com', forcePathStyle: false }),
      'a.json',
      '{}'
    );
    const put = calls.find((call) => call.method === 'PUT');
    const target = new URL(put.url);
    expect(target.hostname).toBe('backup.s3.example.com');
    expect(target.pathname).toBe('/SubsTracker/a.json');
  });
});

describe('runCloudBackup', () => {
  it('WebDAV：默认脱敏 Token，上传到远端并记录状态', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav', BACKUP_RETENTION: 2 });
    await subRepo.save(env, {
      id: 's1',
      name: 'Netflix',
      expiryDate: '2026-08-01T00:00:00.000Z',
      isActive: true
    });

    const { calls } = installFetchMock({
      PROPFIND: () =>
        new Response(
          propfindXml([{ href: '/dav/SubsTracker/substracker-backup-20261201-030000.json', size: 10, modified: 'x' }]),
          { status: 207 }
        )
    });

    const result = await runCloudBackup(env, { trigger: 'manual' });
    expect(result.provider).toBe('webdav');
    expect(result.file).toMatch(/^substracker-backup-\d{8}-\d{6}\.json$/);
    expect(result.size).toBeGreaterThan(0);

    const put = calls.find((call) => call.method === 'PUT');
    const payload = JSON.parse(put.body);
    expect(payload.format).toBe('substracker-backup');
    expect(payload.subscriptions).toHaveLength(1);
    expect(payload.includeSecrets).toBe(false);
    expect(payload.config.TG_BOT_TOKEN).toBe('');
    // 云端凭证属于「设置」排除项，不进备份
    expect(payload.config.WEBDAV_PASSWORD).toBeUndefined();
    expect(payload.config.WEBDAV_URL).toBeUndefined();
    expect(payload.config.BACKUP_RETENTION).toBeUndefined();

    const state = await env.SUBSCRIPTIONS_KV.get('cloud_backup_state', 'json');
    expect(state.lastStatus).toBe('success');
    expect(state.lastFile).toBe(result.file);
    expect(state.lastProvider).toBe('webdav');
  });

  it('WebDAV：设置加密密码并开启 includeSecrets 时写入 Token', async () => {
    await seedConfig({
      BACKUP_PROVIDER: 'webdav',
      CLOUD_BACKUP_SCOPE: 'settings',
      CLOUD_BACKUP_INCLUDE_SECRETS: true,
      CLOUD_BACKUP_ENCRYPT_PASSWORD: 'backup-pass-123'
    });
    let uploaded = '';
    const { calls } = installFetchMock({
      PUT: ({ body }) => {
        uploaded = String(body);
        return new Response('', { status: 201 });
      }
    });
    const result = await runCloudBackup(env, { trigger: 'manual' });
    expect(result.encrypted).toBe(true);
    expect(uploaded).not.toContain('super-secret-token');
    const envelope = JSON.parse(uploaded);
    expect(envelope.format).toBe('substracker-backup-encrypted');
    expect(calls.some((call) => call.method === 'PUT')).toBe(true);
  });

  it('数据范围：不导出 config', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav', CLOUD_BACKUP_SCOPE: 'data' });
    await subRepo.save(env, {
      id: 's1',
      name: 'Netflix',
      expiryDate: '2026-08-01T00:00:00.000Z',
      isActive: true
    });
    const { calls } = installFetchMock();
    await runCloudBackup(env, { trigger: 'manual' });
    const put = calls.find((call) => call.method === 'PUT');
    const payload = JSON.parse(put.body);
    expect(payload.scope).toBe('data');
    expect(payload.config).toBeUndefined();
    expect(payload.subscriptions).toHaveLength(1);
  });

  it('超出保留份数时删除最旧备份（S3）', async () => {
    await seedConfig({ BACKUP_PROVIDER: 's3', BACKUP_RETENTION: 2 });

    const listXml =
      '<?xml version="1.0"?><ListBucketResult>' +
      [
        ['substracker-backup-20261201-030000.json', 3],
        ['substracker-backup-20261202-030000.json', 2],
        ['substracker-backup-20261203-030000.json', 1]
      ]
        .map(([key, size]) => `<Contents><Key>${key}</Key><Size>${size}</Size><LastModified>2026-12-03T03:00:00.000Z</LastModified></Contents>`)
        .join('') +
      '</ListBucketResult>';

    const { calls } = installFetchMock({
      GET: ({ url }) =>
        new URL(url).searchParams.get('list-type') === '2'
          ? new Response(listXml, { status: 200 })
          : new Response('{}', { status: 200 })
    });

    const result = await runCloudBackup(env, { trigger: 'manual' });
    expect(result.pruned).toBe(1);

    const deleted = calls.filter((call) => call.method === 'DELETE');
    expect(deleted).toHaveLength(1);
    expect(new URL(deleted[0].url).pathname).toContain(
      'substracker-backup-20261201-030000.json'
    );
    // 新文件写入的不是被删的那个
    expect(result.file).not.toBe('substracker-backup-20261201-030000.json');
  });

  it('用未保存的 S3 覆盖项备份时，保留份数也作用在 S3 而不是已保存的 WebDAV', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav', BACKUP_RETENTION: 2 });

    const listXml =
      '<?xml version="1.0"?><ListBucketResult>' +
      [
        'substracker-backup-20261201-030000.json',
        'substracker-backup-20261202-030000.json',
        'substracker-backup-20261203-030000.json'
      ]
        .map((key) => `<Contents><Key>${key}</Key><Size>10</Size><LastModified>2026-12-03T03:00:00.000Z</LastModified></Contents>`)
        .join('') +
      '</ListBucketResult>';

    const { calls } = installFetchMock({
      GET: ({ url }) =>
        new URL(url).searchParams.get('list-type') === '2'
          ? new Response(listXml, { status: 200 })
          : new Response('{}', { status: 200 })
    });

    const result = await runCloudBackup(env, {
      trigger: 'manual',
      overrides: { BACKUP_PROVIDER: 's3' }
    });

    expect(result.provider).toBe('s3');
    expect(result.pruned).toBe(1);

    const deleted = calls.filter((call) => call.method === 'DELETE');
    expect(deleted).toHaveLength(1);
    expect(new URL(deleted[0].url).pathname).toContain('substracker-backup-20261201-030000.json');
    // 不应该去列已保存的 WebDAV
    expect(calls.some((call) => call.method === 'PROPFIND')).toBe(false);
  });

  it('配置缺失时抛错并记录失败状态', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav', WEBDAV_PASSWORD: '', WEBDAV_URL: '' });
    installFetchMock();
    await expect(runCloudBackup(env, { trigger: 'manual' })).rejects.toThrow(/WebDAV 服务器地址/);
    const state = await env.SUBSCRIPTIONS_KV.get('cloud_backup_state', 'json');
    expect(state.lastStatus).toBe('failed');
    expect(state.lastMessage).toMatch(/WebDAV/);
  });
});

describe('连接测试', () => {
  it('WebDAV：建目录 + 列目录即成功', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav' });
    installFetchMock({ PROPFIND: () => new Response(propfindXml([]), { status: 207 }) });
    const result = await testCloudBackupTarget(env);
    expect(result.provider).toBe('webdav');
    expect(result.message).toContain('WebDAV');
  });

  it('S3：列对象失败时透出错误', async () => {
    await seedConfig({ BACKUP_PROVIDER: 's3' });
    installFetchMock({
      GET: ({ url }) =>
        new URL(url).searchParams.get('list-type') === '2'
          ? new Response('denied', { status: 403 })
          : new Response('{}', { status: 200 })
    });
    await expect(testCloudBackupTarget(env)).rejects.toThrow(/S3 备份失败|HTTP 403/);
  });
});

describe('定时备份', () => {
  it('未启用时跳过', async () => {
    await seedConfig({ BACKUP_ENABLED: false });
    expect((await maybeRunScheduledBackup(env)).reason).toBe('disabled');
  });

  it('小时不匹配时跳过', async () => {
    await seedConfig({ BACKUP_ENABLED: true, BACKUP_SCHEDULE: 'daily', BACKUP_HOUR: 3 });
    const result = await maybeRunScheduledBackup(env, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.ran).toBe(false);
    expect(result.reason).toBe('hour-mismatch');
  });

  it('到点执行一次，同一天第二次跳过', async () => {
    await seedConfig({ BACKUP_ENABLED: true, BACKUP_SCHEDULE: 'daily', BACKUP_HOUR: 3 });
    installFetchMock();

    // 2026-12-03T19:00:00Z = 北京时间 12-04 03:00
    const now = new Date('2026-12-03T19:00:00.000Z');
    const first = await maybeRunScheduledBackup(env, now);
    expect(first.ran).toBe(true);
    expect(first.file).toMatch(/^substracker-backup-20261204-030000\.json$/);

    const second = await maybeRunScheduledBackup(env, new Date('2026-12-03T19:10:00.000Z'));
    expect(second.ran).toBe(false);
    expect(second.reason).toBe('already-ran-today');
  });

  it('每周模式只在指定星期执行', async () => {
    await seedConfig({
      BACKUP_ENABLED: true,
      BACKUP_SCHEDULE: 'weekly',
      BACKUP_HOUR: 3,
      BACKUP_WEEKLY_DAY: 5
    });
    installFetchMock();
    // 2026-12-03T19:00Z = 北京时间 12-04（周五）
    const friday = await maybeRunScheduledBackup(env, new Date('2026-12-03T19:00:00.000Z'));
    expect(friday.ran).toBe(true);

    await clearKv();
    await seedConfig({
      BACKUP_ENABLED: true,
      BACKUP_SCHEDULE: 'weekly',
      BACKUP_HOUR: 3,
      BACKUP_WEEKLY_DAY: 1
    });
    installFetchMock();
    const notMonday = await maybeRunScheduledBackup(env, new Date('2026-12-03T19:00:00.000Z'));
    expect(notMonday.reason).toBe('weekday-mismatch');
  });
});

describe('加密备份（AES-256-GCM）', () => {
  it('没设密码时不加密，直接上传明文', async () => {
    await seedConfig({ CLOUD_BACKUP_ENCRYPT_PASSWORD: '' });
    const { calls } = installFetchMock();
    const result = await runCloudBackup(env, { trigger: 'manual' });
    expect(result.encrypted).toBe(false);
    const put = calls.find((call) => call.method === 'PUT');
    expect(JSON.parse(put.body).format).toBe('substracker-backup');
  });

  it('包含密钥但没设密码 → 拒绝执行', async () => {
    await seedConfig({ CLOUD_BACKUP_SCOPE: 'settings', CLOUD_BACKUP_INCLUDE_SECRETS: true });
    installFetchMock();
    await expect(runCloudBackup(env, { trigger: 'manual' })).rejects.toThrow(/密码/);
  });

  it('上传内容是加密信封，且恢复时用保存的密码解密', async () => {
    await seedConfig({
      BACKUP_PROVIDER: 'webdav',
      CLOUD_BACKUP_ENCRYPT_PASSWORD: 'backup-pass-123',
      BACKUP_RETENTION: 2
    });

    let uploaded = '';
    const fileName = 'substracker-backup-20261203-110000.json';
    const href = `${WEBDAV_BASE}/SubsTracker/${fileName}`;
    installFetchMock({
      PUT: ({ body }) => {
        uploaded = String(body);
        return new Response('', { status: 201 });
      },
      PROPFIND: () =>
        new Response(propfindXml([{ href, size: uploaded.length, modified: 'Wed, 03 Dec 2026 03:00:00 GMT' }]), {
          status: 207
        }),
      GET: () => new Response(uploaded, { status: 200 })
    });

    const result = await runCloudBackup(env, {
      trigger: 'manual',
      now: new Date('2026-12-03T03:00:00.000Z')
    });
    expect(result.encrypted).toBe(true);
    expect(result.file).toBe(fileName);

    const envelope = JSON.parse(uploaded);
    expect(envelope.format).toBe('substracker-backup-encrypted');
    expect(uploaded).not.toContain('super-secret-token');

    const restored = await restoreFromCloudBackup(env, { file: fileName, mode: 'merge' });
    expect(restored.encrypted).toBe(true);
  });

  it('密码不对时恢复失败并提示密码问题', async () => {
    await seedConfig({ CLOUD_BACKUP_ENCRYPT_PASSWORD: 'backup-pass-123' });
    const { encryptBackupText } = await import('../../src/services/backup/crypto.js');
    const envelope = await encryptBackupText('{"format":"substracker-backup","subscriptions":[]}', 'right-pass');

    const fileName = 'substracker-backup-20261203-110000.json';
    const href = `${WEBDAV_BASE}/SubsTracker/${fileName}`;
    installFetchMock({
      PROPFIND: () => new Response(propfindXml([{ href, size: 10, modified: 'Wed, 03 Dec 2026 03:00:00 GMT' }]), { status: 207 }),
      GET: () => new Response(envelope, { status: 200 })
    });

    await expect(
      restoreFromCloudBackup(env, { file: fileName, mode: 'merge', password: 'wrong-pass' })
    ).rejects.toThrow(/解密失败/);
  });
});

describe('listCloudBackups / restoreFromCloudBackup', () => {
  it('列表只保留本项目前缀并按时间倒序', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav' });
    installFetchMock({
      PROPFIND: () =>
        new Response(
          propfindXml([
            { href: '/dav/SubsTracker/substracker-backup-20261201-030000.json', size: 1, modified: 'a' },
            { href: '/dav/SubsTracker/substracker-backup-20261203-030000.json', size: 3, modified: 'c' },
            { href: '/dav/SubsTracker/other-file.json', size: 2, modified: 'b' }
          ]),
          { status: 207 }
        )
    });

    const files = await listCloudBackups(env);
    expect(files.map((file) => file.name)).toEqual([
      'substracker-backup-20261203-030000.json',
      'substracker-backup-20261201-030000.json'
    ]);
  });

  it('恢复时找不到文件 → 404', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav' });
    installFetchMock();
    await expect(restoreFromCloudBackup(env, { file: 'substracker-backup-20250101-000000.json' })).rejects.toThrow(
      /找不到/
    );
  });

  it('从远端备份恢复订阅', async () => {
    await seedConfig({ BACKUP_PROVIDER: 'webdav' });
    const backupPayload = {
      format: 'substracker-backup',
      version: 1,
      exportedAt: '2026-12-03T00:00:00.000Z',
      config: { TG_CHAT_ID: '999' },
      categories: ['视频'],
      subscriptions: [
        {
          id: 'remote-1',
          name: 'RemoteSub',
          expiryDate: '2026-12-31T00:00:00.000Z',
          isActive: true
        }
      ],
      reminderRules: {}
    };

    installFetchMock({
      PROPFIND: () =>
        new Response(
          propfindXml([
            { href: '/dav/SubsTracker/substracker-backup-20261203-030000.json', size: 99, modified: 'c' }
          ]),
          { status: 207 }
        ),
      GET: () => new Response(JSON.stringify(backupPayload), { status: 200 })
    });

    const result = await restoreFromCloudBackup(env, {
      file: 'substracker-backup-20261203-030000.json',
      mode: 'merge'
    });

    expect(result.file).toBe('substracker-backup-20261203-030000.json');
    expect(result.subscriptions).toBe(1);

    const subs = await subRepo.listAll(env);
    expect(subs.map((sub) => sub.id)).toContain('remote-1');
  });
});
