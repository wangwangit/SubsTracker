// @ts-check
/**
 * S3 兼容对象存储客户端（AWS SigV4）
 *
 * 使用 WebCrypto 完成签名，可直接运行在 Cloudflare Workers 上。
 * 兼容：AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS（S3 兼容）等。
 * SigV4 实现参考 NodeWarden 的 backup-uploader。
 */

/**
 * @param {string} message
 * @param {number} [status]
 */
function s3Error(message, status = 500) {
  const error = new Error(message);
  // @ts-ignore
  error.status = status;
  return error;
}

/**
 * 校验并规范化 S3 配置
 * @param {{ endpoint?: string, bucket?: string, region?: string, accessKeyId?: string, secretAccessKey?: string, prefix?: string, forcePathStyle?: boolean }} raw
 */
export function normalizeS3Config(raw = {}) {
  const endpoint = String(raw.endpoint || '').trim().replace(/\/+$/g, '');
  if (!endpoint) throw s3Error('请填写 S3 Endpoint', 400);

  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw s3Error('S3 Endpoint 不是合法 URL', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw s3Error('S3 Endpoint 必须以 http:// 或 https:// 开头', 400);
  }

  const bucket = String(raw.bucket || '').trim();
  if (!bucket) throw s3Error('请填写 S3 桶名称', 400);
  if (bucket.includes('/') || bucket.includes('\\')) {
    throw s3Error('桶名称不能包含 / 或 \\，子目录请填到「对象前缀」', 400);
  }

  const accessKeyId = String(raw.accessKeyId || '').trim();
  if (!accessKeyId) throw s3Error('请填写 S3 Access Key ID', 400);

  const secretAccessKey = String(raw.secretAccessKey || '');
  if (!secretAccessKey) throw s3Error('请填写 S3 Secret Access Key', 400);

  const prefix = String(raw.prefix || 'SubsTracker')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (prefix.split('/').some((part) => part === '..')) {
    throw s3Error('S3 路径前缀不能包含 ..', 400);
  }

  return {
    endpoint: parsed.toString().replace(/\/+$/g, ''),
    bucket,
    region: String(raw.region || 'auto').trim() || 'auto',
    accessKeyId,
    secretAccessKey,
    prefix,
    forcePathStyle: raw.forcePathStyle !== false
  };
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeKeyPath(key) {
  return String(key || '')
    .split('/')
    .filter(Boolean)
    .map(encodeRfc3986)
    .join('/');
}

async function sha256Hex(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256Raw(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(signature);
}

function canonicalQueryString(searchParams) {
  return Array.from(searchParams.entries())
    .sort(([aKey, aValue], [bKey, bValue]) => (aKey === bKey ? (aValue < bValue ? -1 : 1) : aKey < bKey ? -1 : 1))
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join('&');
}

/**
 * @param {string} method
 * @param {URL} url
 * @param {Record<string, string>} headers 参与签名的小写头
 * @param {string} payloadHashHex
 * @param {ReturnType<typeof normalizeS3Config>} config
 */
async function buildAuthorization(method, url, headers, payloadHashHex, config) {
  const amzDate = headers['x-amz-date'];
  const shortDate = amzDate.slice(0, 8);

  const headerEntries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = headerEntries
    .map(([name, value]) => `${name}:${String(value).trim().replace(/\s+/g, ' ')}`)
    .join('\n');
  const signedHeaders = headerEntries.map(([name]) => name).join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname || '/',
    canonicalQueryString(url.searchParams),
    `${canonicalHeaders}\n`,
    signedHeaders,
    payloadHashHex
  ].join('\n');

  const credentialScope = `${shortDate}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest)
  ].join('\n');

  const kDate = await hmacSha256Raw(new TextEncoder().encode(`AWS4${config.secretAccessKey}`), shortDate);
  const kRegion = await hmacSha256Raw(kDate, config.region);
  const kService = await hmacSha256Raw(kRegion, 's3');
  const kSigning = await hmacSha256Raw(kService, 'aws4_request');
  const signatureBytes = await hmacSha256Raw(kSigning, stringToSign);
  const signature = Array.from(signatureBytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

  return `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** @param {ReturnType<typeof normalizeS3Config>} config */
function bucketBaseUrl(config) {
  if (!config.forcePathStyle) {
    const url = new URL(config.endpoint);
    if (!url.hostname.startsWith(`${config.bucket}.`)) {
      url.hostname = `${config.bucket}.${url.hostname}`;
    }
    return url;
  }
  return new URL(`${config.endpoint}/${encodeRfc3986(config.bucket)}`);
}

/** @param {ReturnType<typeof normalizeS3Config>} config */
function objectKey(config, fileName) {
  return config.prefix ? `${config.prefix}/${fileName}` : fileName;
}

/** @param {ReturnType<typeof normalizeS3Config>} config */
function objectUrl(config, key) {
  return new URL(`${bucketBaseUrl(config).toString().replace(/\/+$/g, '')}/${encodeKeyPath(key)}`);
}

/**
 * 发送一个已签名请求
 * @param {ReturnType<typeof normalizeS3Config>} config
 * @param {'GET'|'PUT'|'DELETE'|'HEAD'} method
 * @param {URL} url
 * @param {string} [body]
 * @param {string} [contentType]
 */
async function signedRequest(config, method, url, body, contentType) {
  const payload = body == null ? '' : body;
  const payloadHashHex = await sha256Hex(payload);
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');

  /** @type {Record<string, string>} */
  const signedHeaders = {
    host: url.host,
    'x-amz-content-sha256': payloadHashHex,
    'x-amz-date': amzDate
  };
  if (method === 'PUT') signedHeaders['content-type'] = contentType || 'application/octet-stream';

  const authorization = await buildAuthorization(method, url, signedHeaders, payloadHashHex, config);

  /** @type {HeadersInit} */
  const headers = {
    Authorization: authorization,
    'x-amz-content-sha256': payloadHashHex,
    'x-amz-date': amzDate
  };
  if (method === 'PUT') headers['Content-Type'] = signedHeaders['content-type'];

  /** @type {RequestInit} */
  const options = { method, headers };
  if (method === 'PUT') options.body = payload;
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      options.signal = AbortSignal.timeout(30000);
    }
  } catch {
    /* ignore */
  }

  return fetch(url.toString(), options);
}

/**
 * 上传对象
 * @param {ReturnType<typeof normalizeS3Config>} config
 * @param {string} fileName
 * @param {string} body
 */
export async function putObject(config, fileName, body, contentType = 'application/json; charset=utf-8') {
  if (!fileName || fileName.includes('/') || fileName.includes('\\')) {
    throw s3Error('非法的备份文件名', 400);
  }
  const key = objectKey(config, fileName);
  const response = await signedRequest(config, 'PUT', objectUrl(config, key), body, contentType);
  if (![200, 201, 204].includes(response.status)) {
    throw await describeFailure('S3 上传失败', response);
  }
  return key;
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
 * 把 S3 错误响应体里的 Code / Message 抽出来，便于定位 403 是权限还是签名
 * @param {string} action
 * @param {Response} response
 */
async function describeFailure(action, response) {
  let detail = '';
  try {
    const text = await response.text();
    const code = text.match(/<(?:[^\s:>]+:)?Code\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?Code>/i);
    const message = text.match(/<(?:[^\s:>]+:)?Message\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?Message>/i);
    if (code) {
      detail = decodeXml(code[1].trim()) + (message ? `: ${decodeXml(message[1].trim())}` : '');
    } else if (text) {
      detail = text.replace(/<[^>]*>/g, ' ').trim().slice(0, 120);
    }
  } catch {
    /* 响应体读不出来就只报状态码 */
  }
  return s3Error(`${action}: HTTP ${response.status}${detail ? `（${detail}）` : ''}`, 502);
}

/**
 * 列出前缀下的对象
 * @param {ReturnType<typeof normalizeS3Config>} config
 */
export async function listObjects(config) {
  const items = [];
  let continuationToken = '';

  do {
    const url = bucketBaseUrl(config);
    url.searchParams.set('list-type', '2');
    if (config.prefix) url.searchParams.set('prefix', `${config.prefix}/`);
    url.searchParams.set('max-keys', '1000');
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken);

    const response = await signedRequest(config, 'GET', url);
    if (!response.ok) {
      throw await describeFailure('列出 S3 备份失败', response);
    }

    const xml = await response.text();
    const contents = xml.match(/<(?:[^\s:>]+:)?Contents\b[^>]*>[\s\S]*?<\/(?:[^\s:>]+:)?Contents>/gi) || [];
    for (const block of contents) {
      const keyMatch = block.match(/<(?:[^\s:>]+:)?Key\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?Key>/i);
      if (!keyMatch) continue;
      const key = decodeXml(keyMatch[1]);
      const sizeMatch = block.match(/<(?:[^\s:>]+:)?Size\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?Size>/i);
      const modifiedMatch = block.match(/<(?:[^\s:>]+:)?LastModified\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?LastModified>/i);
      items.push({
        key,
        name: key.split('/').filter(Boolean).pop() || key,
        size: sizeMatch ? Number(sizeMatch[1]) : null,
        modifiedAt: modifiedMatch ? decodeXml(modifiedMatch[1]) : null
      });
    }

    const tokenMatch = xml.match(/<(?:[^\s:>]+:)?NextContinuationToken\b[^>]*>([\s\S]*?)<\/(?:[^\s:>]+:)?NextContinuationToken>/i);
    continuationToken = tokenMatch ? decodeXml(tokenMatch[1]) : '';
  } while (continuationToken);

  return items;
}

/**
 * 下载对象
 * @param {ReturnType<typeof normalizeS3Config>} config
 * @param {string} key
 */
export async function getObject(config, key) {
  const response = await signedRequest(config, 'GET', objectUrl(config, key));
  if (!response.ok) {
    throw await describeFailure('读取 S3 备份失败', response);
  }
  return response.text();
}

/**
 * 删除对象
 * @param {ReturnType<typeof normalizeS3Config>} config
 * @param {string} key
 */
export async function deleteObject(config, key) {
  const response = await signedRequest(config, 'DELETE', objectUrl(config, key));
  if (![200, 204, 404].includes(response.status)) {
    throw await describeFailure('删除 S3 备份失败', response);
  }
}

/**
 * 连通性测试：列一次对象
 * @param {ReturnType<typeof normalizeS3Config>} config
 */
export async function testConnection(config) {
  await listObjects(config);
  return 'S3 连接成功';
}
