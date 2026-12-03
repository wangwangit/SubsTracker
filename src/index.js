// @ts-check
/**
 * Worker 入口
 *
 * fetch handler 委托给 Hono 应用（src/app.js）。
 * scheduled handler 触发定时任务执行。
 *
 */

import app from './app.js';
import { ensureMigrations } from './data/migrate.js';
import { checkExpiringSubscriptions } from './services/scheduler.js';
import { maybeRunScheduledBackup } from './services/backup/cloud.js';

export default {
  fetch: app.fetch,

  /**
   * 每小时由 Cron 触发一次。
   *
   * @param {ScheduledEvent} event
   * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
   * @param {ExecutionContext} ctx
   */
  async scheduled(event, env, ctx) {
    void ctx;
    try {
      await ensureMigrations(env);
    } catch (err) {
      console.error('[index] scheduled 迁移失败:', err);
    }
    console.log(
      '[Workers] 定时任务触发',
      'cron:',
      event?.cron || '(unknown)',
      'UTC:',
      new Date().toISOString()
    );
    await checkExpiringSubscriptions(env);

    // 云端备份（WebDAV / S3）：到点才真正上传，其余小时直接返回
    try {
      const backupResult = /** @type {any} */ (await maybeRunScheduledBackup(env));
      if (backupResult && backupResult.ran) {
        console.log('[backup] 定时备份成功:', backupResult.provider, backupResult.file);
      }
    } catch (err) {
      console.error('[backup] 定时备份异常:', err);
    }
  }
};
