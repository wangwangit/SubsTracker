// @ts-check
/**
 * 配置与数据备份 / 恢复（HTTP 层，对应「本地备份」）
 *
 * GET  /api/backup?scope=data|settings&includeSecrets=0|1
 * POST /api/restore  body: { backup, mode: 'merge'|'replace', password?: string }
 *
 * 载荷的构建与落库在 services/backup/payload.js，云端备份（WebDAV / S3）复用同一份载荷。
 * 本地备份密码取 LOCAL_BACKUP_ENCRYPT_PASSWORD：有密码即加密导出，留空即明文。
 */
import { getConfig } from '../../data/config.js';
import { applyBackupPayload, buildBackupPayload } from '../../services/backup/payload.js';
import { decryptBackupText, encryptBackupText, isEncryptedBackup } from '../../services/backup/crypto.js';

/**
 * @param {any} data
 * @param {number} [status]
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** substracker-backup-YYYYMMDD-HHmmss.json */
function localFileName(now = new Date()) {
  const stamp =
    `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}` +
    `-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`;
  return `substracker-backup-${stamp}.json`;
}

/**
 * GET /api/backup
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleExportBackup(request, env) {
  try {
    const url = new URL(request.url);
    const scope = url.searchParams.get('scope') === 'data' ? 'data' : 'settings';
    const includeSecrets =
      url.searchParams.get('includeSecrets') === '1' ||
      url.searchParams.get('includeSecrets') === 'true';

    const config = await getConfig(env);
    const password =
      typeof config.LOCAL_BACKUP_ENCRYPT_PASSWORD === 'string' ? config.LOCAL_BACKUP_ENCRYPT_PASSWORD : '';

    if (includeSecrets && !password) {
      return json({ success: false, message: '导出含密钥的备份前，请先设置本地备份加密密码' }, 400);
    }

    const backup = await buildBackupPayload(env, { scope, includeSecrets });
    let body = JSON.stringify(backup, null, 2);
    if (password) {
      body = await encryptBackupText(body, password);
    }

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${localFileName()}"`,
        'X-Backup-Encrypted': password ? '1' : '0',
        'X-Backup-Scope': backup.scope
      }
    });
  } catch (error) {
    console.error('[backup] 导出失败:', error);
    return json(
      { success: false, message: '导出失败: ' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}

/**
 * POST /api/restore
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleImportBackup(request, env) {
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '请求体不是合法 JSON' }, 400);
    }

    // 兼容：body 直接是备份，或 { backup, mode, password }
    let rawBackup = body && body.backup ? body.backup : body;
    const mode = body && body.mode === 'replace' ? 'replace' : 'merge';
    const requestPassword = body && typeof body.password === 'string' ? body.password : '';

    if (isEncryptedBackup(rawBackup)) {
      const config = await getConfig(env);
      const password =
        requestPassword ||
        (typeof config.LOCAL_BACKUP_ENCRYPT_PASSWORD === 'string'
          ? config.LOCAL_BACKUP_ENCRYPT_PASSWORD
          : '');
      if (!password) {
        return json({ success: false, message: '该备份已加密，请输入解密密码' }, 400);
      }
      const plaintext = await decryptBackupText(rawBackup, password);
      try {
        rawBackup = JSON.parse(plaintext);
      } catch {
        return json({ success: false, message: '解密后的备份内容不是合法 JSON' }, 400);
      }
    }

    const stats = await applyBackupPayload(env, rawBackup, { mode });

    return json({
      success: true,
      message: `恢复完成（模式: ${mode === 'replace' ? '覆盖' : '合并'}）`,
      stats
    });
  } catch (error) {
    console.error('[backup] 导入失败:', error);
    // @ts-ignore
    const status = error && error.status ? error.status : 500;
    const message = error && error.message ? error.message : String(error);
    return json(
      { success: false, message: status === 400 ? message : '导入失败: ' + message },
      status
    );
  }
}
