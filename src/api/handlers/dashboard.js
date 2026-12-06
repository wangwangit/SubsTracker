// 注：dashboard 业务逻辑较多，此处不启用 // @ts-check（依赖外部 currency 模块的复杂返回类型）
/**
 * 仪表盘统计 handler
 *
 * 改动：
 * - 用户时区从 config.TIMEZONE 读取（不再硬编码 'UTC'）
 * - schedulerStatus / schedulerStatusHistory 从新的 scheduler-logs.repo 取
 *   旧 'scheduler_status' / 'scheduler_status_history' 已废弃（迁移会清掉）
 *
 */
import { getAllSubscriptions } from '../../data/subscriptions.js';
import {
  getDynamicRates,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
} from '../../core/currency.js';
import { getCurrentTimeInTimezone, getDaysBetween } from '../../core/time.js';
import * as schedulerLogsRepo from '../../data/scheduler-logs.repo.js';

/**
 * 从调度日志条目提取渠道发送统计（兼容 extra.channelResults 与老结构 sendResult）。
 *
 * @param {any} entry
 * @returns {{ attempted: number, successCount: number, failedCount: number }}
 */
function deriveSendResult(entry) {
  if (entry && entry.sendResult && typeof entry.sendResult === 'object') {
    return {
      attempted: Number(entry.sendResult.attempted) || 0,
      successCount: Number(entry.sendResult.successCount) || 0,
      failedCount: Number(entry.sendResult.failedCount) || 0
    };
  }
  const cr = entry && entry.extra && entry.extra.channelResults;
  if (cr && typeof cr === 'object' && !Array.isArray(cr)) {
    const results = Object.values(cr);
    const successCount = results.filter(Boolean).length;
    const failedCount = results.length - successCount;
    return {
      attempted: results.length,
      successCount,
      failedCount
    };
  }
  const sentCount = Number(entry && entry.sentCount) || 0;
  return {
    attempted: sentCount,
    successCount: sentCount,
    failedCount: 0
  };
}

/**
 * 将 scheduler-logs.repo 的原始条目规范化为前后端统一结构（同时保留原始字段与兼容字段）。
 *
 * @param {any} entry
 */
function normalizeSchedulerEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const sendResult = deriveSendResult(entry);
  const sentCount = Number(entry.sentCount) || 0;
  return {
    ...entry,
    lastRunAt: entry.lastRunAt || entry.startedAt || entry.finishedAt || null,
    timezone: entry.timezone || 'UTC',
    currentHour: entry.currentHour,
    configuredHours: Array.isArray(entry.configuredHours) ? entry.configuredHours : [],
    shouldNotifyThisHour: entry.inWindow !== undefined ? !!entry.inWindow : !!entry.shouldNotifyThisHour,
    checkedSubscriptions: entry.checkedCount ?? entry.checkedSubscriptions ?? 0,
    activeSubscriptions: entry.checkedCount ?? entry.activeSubscriptions ?? 0,
    expiringMatched: entry.matchedCount ?? entry.expiringMatched ?? 0,
    dedupeSkipped: entry.dedupedCount ?? entry.dedupeSkipped ?? 0,
    updatedSubscriptions: entry.autoRenewedCount ?? entry.updatedSubscriptions ?? 0,
    sent: sentCount > 0 || entry.sent === true,
    sendResult,
    reason: entry.reason,
    status: entry.status,
    extra: entry.extra
  };
}

async function handleDashboardStats(env, config) {
  try {
    const subscriptions = await getAllSubscriptions(env);
    const timezone = (config && config.TIMEZONE) || 'UTC';

    /** 从结构化日志库读最新调度状态，统一映射 schedulerStatus 与 schedulerStatusHistory */
    let schedulerStatus = null;
    let schedulerStatusHistory = [];
    try {
      const recent = await schedulerLogsRepo.getRecent(env, 10);
      schedulerStatusHistory = recent.map(normalizeSchedulerEntry).filter(Boolean);
      if (schedulerStatusHistory.length > 0) {
        schedulerStatus = schedulerStatusHistory[0];
      }
    } catch (error) {
      console.error('读取调度日志失败:', error);
    }

    const rates = await getDynamicRates(env);
    const monthlyExpense = calculateMonthlyExpense(subscriptions, timezone, rates);
    const yearlyExpense = calculateYearlyExpense(subscriptions, timezone, rates);
    const recentPayments = getRecentPayments(subscriptions, timezone);
    const upcomingRenewals = getUpcomingRenewals(subscriptions, timezone);
    const expenseByType = getExpenseByType(subscriptions, timezone, rates);
    const expenseByCategory = getExpenseByCategory(subscriptions, timezone, rates);

    const activeSubscriptions = subscriptions.filter((s) => s.isActive);
    const now = getCurrentTimeInTimezone(timezone);
    const expiringSoon = activeSubscriptions.filter((s) => {
      if (!s.expiryDate) return false;
      const expiryDate = new Date(s.expiryDate);
      if (Number.isNaN(expiryDate.getTime())) return false;
      const days = getDaysBetween(now, expiryDate, timezone);
      return days >= 0 && days <= 7;
    }).length;

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          monthlyExpense,
          yearlyExpense,
          activeSubscriptions: {
            active: activeSubscriptions.length,
            total: subscriptions.length,
            expiringSoon
          },
          recentPayments,
          upcomingRenewals,
          expenseByType,
          expenseByCategory,
          schedulerStatus,
          schedulerStatusHistory,
          /** 新增：用户时区（前端可据此显示） */
          timezone
        }
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('获取仪表盘统计失败:', error);
    return new Response(
      JSON.stringify({
        success: false,
        message: '获取统计数据失败: ' + (error && error.message ? error.message : error)
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { handleDashboardStats };
