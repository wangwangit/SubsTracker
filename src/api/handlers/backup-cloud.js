// @ts-check
/**
 * 云端备份 API（WebDAV / S3）
 *
 * 路径（相对 /api）：
 * - GET  /backup/cloud/status   配置汇总 + 上次运行结果
 * - POST /backup/cloud/test     连接测试（可携带未保存的表单值）
 * - POST /backup/cloud/run      立即备份
 * - GET  /backup/cloud/files    远端备份列表
 * - POST /backup/cloud/restore  从远端备份恢复
 */
import {
  getCloudBackupStatus,
  listCloudBackups,
  restoreFromCloudBackup,
  runCloudBackup,
  testCloudBackupTarget
} from '../../services/backup/cloud.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * 从前端请求体里取出覆盖项
 * 兼容两种写法：{ overrides: {...} } 或直接平铺的配置字段
 * @param {Request} request
 */
async function readOverrides(request) {
  try {
    const body = await request.json();
    if (body && typeof body === 'object' && body.overrides && typeof body.overrides === 'object') {
      return body.overrides;
    }
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function errorStatus(error) {
  return error && error.status ? error.status : 500;
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

/**
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} path 形如 /backup/cloud/status
 */
export async function handleCloudBackupRoutes(request, env, path) {
  const method = request.method;

  if (path === '/backup/cloud/status' && method === 'GET') {
    try {
      const status = await getCloudBackupStatus(env);
      return json({ success: true, data: status });
    } catch (error) {
      return json({ success: false, message: errorMessage(error) }, errorStatus(error));
    }
  }

  if (path === '/backup/cloud/test' && method === 'POST') {
    try {
      const overrides = await readOverrides(request);
      const result = await testCloudBackupTarget(env, overrides);
      return json({ success: true, message: result.message, provider: result.provider });
    } catch (error) {
      console.error('[backup] 连接测试失败:', errorMessage(error));
      return json({ success: false, message: errorMessage(error) }, errorStatus(error));
    }
  }

  if (path === '/backup/cloud/run' && method === 'POST') {
    try {
      const overrides = await readOverrides(request);
      const result = await runCloudBackup(env, { trigger: 'manual', overrides });
      return json({
        success: true,
        message: `备份成功（${result.providerLabel}）`,
        data: result
      });
    } catch (error) {
      console.error('[backup] 手动备份失败:', errorMessage(error));
      return json({ success: false, message: errorMessage(error) }, errorStatus(error));
    }
  }

  if (path === '/backup/cloud/files' && method === 'GET') {
    try {
      const files = await listCloudBackups(env);
      return json({ success: true, data: files });
    } catch (error) {
      console.error('[backup] 获取备份列表失败:', errorMessage(error));
      return json({ success: false, message: errorMessage(error), data: [] }, errorStatus(error));
    }
  }

  if (path === '/backup/cloud/restore' && method === 'POST') {
    try {
      /** @type {any} */
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }

      const result = await restoreFromCloudBackup(env, {
        file: body.file,
        mode: body.mode === 'replace' ? 'replace' : 'merge',
        includeSecrets: body.includeSecrets === true,
        password: typeof body.password === 'string' ? body.password : ''
      });

      return json({
        success: true,
        message: `恢复完成（模式: ${result.mode === 'replace' ? '覆盖' : '合并'}）`,
        stats: {
          subscriptions: result.subscriptions,
          reminderRules: result.reminderRules,
          categories: result.categories,
          configRestored: result.configRestored,
          secretsApplied: result.secretsApplied
        },
        file: result.file
      });
    } catch (error) {
      console.error('[backup] 云端恢复失败:', errorMessage(error));
      return json({ success: false, message: errorMessage(error) }, errorStatus(error));
    }
  }

  return null;
}
