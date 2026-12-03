// @ts-check
/**
 * WebDAV 客户端（Cloudflare Workers 环境）
 *
 * 只做备份需要的最小集合：建目录 / 上传 / 列表 / 下载 / 删除 / 连通性测试。
 * 实现参考 MiSub 的 webdav-backup-handler：Basic Auth + MKCOL + PROPFIND。
 */

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>`;

/**
 * @param {string} message
 * @param {number} [status]
 */
function webdavError(message, status = 500) {
  const error = new Error(message);
  // @ts-ignore
  error.status = status;
  return error;
}

/** UTF-8 → Base64（Workers 里 btoa 只接受 latin1） */
function base64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function buildAuthHeader(username, password) {
  return `Basic ${base64Utf8(`${username || ''}:${password || ''}`)}`;
}

/**
 * 校验并规范化 WebDAV 配置
 * @param {{ url?: string, username?: string, password?: string, remotePath?: string }} raw
 */
export function normalizeWebdavConfig(raw = {}) {
  const url = String(raw.url || '').trim();
  if (!url) throw webdavError('请填写 WebDAV 服务器地址', 400);

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw webdavError('WebDAV 地址不是合法 URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw webdavError('WebDAV 地址必须以 http:// 或 https:// 开头', 400);
  }

  const username = String(raw.username || '').trim();
  if (!username) throw webdavError('请填写 WebDAV 用户名', 400);
  const password = String(raw.password || '');
  if (!password) throw webdavError('请填写 WebDAV 密码', 400);

  const remotePath = String(raw.remotePath || 'SubsTracker')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (remotePath.split('/').some((part) => part === '..')) {
    throw webdavError('WebDAV 远程目录不能包含 ..', 400);
  }

  return {
    baseUrl: parsed.toString().replace(/\/+$/g, ''),
    username,
    password,
    remotePath
  };
}

/** @param {ReturnType<typeof normalizeWebdavConfig>} config */
function authHeaderOf(config) {
  return buildAuthHeader(config.username, config.password);
}

/**
 * 拼接远端 URL（逐段编码，保留 baseUrl 自带的路径）
 * @param {string} baseUrl
 * @param {string} relativePath
 */
function buildUrl(baseUrl, relativePath) {
  const segments = String(relativePath || '')
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part));
  return segments.length ? `${baseUrl}/${segments.join('/')}` : baseUrl;
}

function fetchOptions(config, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', authHeaderOf(config));
  /** @type {RequestInit} */
  const options = { ...init, headers };
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      options.signal = AbortSignal.timeout(20000);
    }
  } catch {
    /* ignore */
  }
  return options;
}

/**
 * 逐级创建远程目录（405 = 已存在）
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 */
export async function ensureDirectory(config) {
  const segments = config.remotePath.split('/').filter(Boolean);
  let current = '';
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    const response = await fetch(buildUrl(config.baseUrl, current), fetchOptions(config, { method: 'MKCOL' }));
    if (![200, 201, 204, 405].includes(response.status)) {
      throw webdavError(`创建 WebDAV 目录失败: HTTP ${response.status}`, 502);
    }
  }
}

/**
 * 上传一个文件（自动建目录）
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 * @param {string} fileName
 * @param {string} body
 * @param {string} [contentType]
 */
export async function putFile(config, fileName, body, contentType = 'application/json; charset=utf-8') {
  if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
    throw webdavError('非法的备份文件名', 400);
  }
  await ensureDirectory(config);

  const response = await fetch(
    buildUrl(config.baseUrl, config.remotePath ? `${config.remotePath}/${fileName}` : fileName),
    fetchOptions(config, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body
    })
  );

  if (![200, 201, 204].includes(response.status)) {
    throw webdavError(`WebDAV 上传失败: HTTP ${response.status}`, 502);
  }

  return buildUrl(config.baseUrl, config.remotePath ? `${config.remotePath}/${fileName}` : fileName);
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

/**
 * 解析 PROPFIND 响应里的文件条目
 * @param {string} xml
 * @param {string} baseUrl
 */
function parseEntries(xml, baseUrl) {
  const endpoint = new URL(baseUrl);
  const endpointPath = endpoint.pathname.replace(/\/+$/, '');
  const items = [];

  const responseBlocks = xml.match(/<(?:[^\s:>]+:)?response\b[^>]*>[\s\S]*?<\/(?:[^\s:>]+:)?response>/gi) || [];
  for (const block of responseBlocks) {
    const hrefMatch = block.match(/<(?:[^\s:>]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?href>/i);
    if (!hrefMatch) continue;
    const href = decodeXml(hrefMatch[1].trim());

    let target;
    try {
      target = new URL(href, `${endpoint.origin}/`);
    } catch {
      continue;
    }
    // 不允许把其它站点的地址当成可凭据访问的对象
    if (target.origin !== endpoint.origin) continue;
    if (href.endsWith('/')) continue;

    const isInBase = endpointPath
      ? target.pathname === endpointPath || target.pathname.startsWith(`${endpointPath}/`)
      : true;
    if (!isInBase) continue;

    const name = decodeURIComponent(target.pathname.split('/').filter(Boolean).pop() || '');
    const sizeMatch = block.match(/<(?:[^\s:>]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?getcontentlength>/i);
    const modifiedMatch = block.match(/<(?:[^\s:>]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?getlastmodified>/i);
    const resourceTypeMatch = block.match(/<(?:[^\s:>]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[^\s:]+:)?resourcetype>/i);

    items.push({
      name,
      url: `${target.origin}${target.pathname}`,
      isDirectory: !!(resourceTypeMatch && /collection/i.test(resourceTypeMatch[1])),
      size: sizeMatch ? Number(sizeMatch[1]) : null,
      modifiedAt: modifiedMatch ? decodeXml(modifiedMatch[1].trim()) : null
    });
  }

  return items;
}

/**
 * 列出远程目录下的文件
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 */
export async function listFiles(config) {
  const path = config.remotePath || '/';
  const response = await fetch(
    buildUrl(config.baseUrl, path),
    fetchOptions(config, {
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY
    })
  );

  if (!response.ok) {
    throw webdavError(`列出 WebDAV 备份失败: HTTP ${response.status}`, 502);
  }

  const xml = await response.text();
  return parseEntries(xml, config.baseUrl).filter((item) => !item.isDirectory);
}

/**
 * 下载一个远端文件
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 * @param {string} url
 */
export async function getFile(config, url) {
  const response = await fetch(url, fetchOptions(config, { method: 'GET' }));
  if (!response.ok) {
    throw webdavError(`读取 WebDAV 备份失败: HTTP ${response.status}`, 502);
  }
  return response.text();
}

/**
 * 删除远端文件
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 * @param {string} url
 */
export async function deleteFile(config, url) {
  const response = await fetch(url, fetchOptions(config, { method: 'DELETE' }));
  if (![200, 202, 204, 404].includes(response.status)) {
    throw webdavError(`删除 WebDAV 备份失败: HTTP ${response.status}`, 502);
  }
}

/**
 * 连通性测试：建目录 + 列目录
 * @param {ReturnType<typeof normalizeWebdavConfig>} config
 */
export async function testConnection(config) {
  await ensureDirectory(config);
  await listFiles(config);
  return 'WebDAV 连接成功';
}
