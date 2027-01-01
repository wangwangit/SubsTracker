// @ts-check
/**
 * 仪表盘统计 API 与页面回归测试（覆盖 Issue #210 及同源问题）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as schedulerLogsRepo from '../../src/data/scheduler-logs.repo.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import dashboardPageHtml from '../../src/views/dashboardPage.html';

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
      JWT_SECRET: 'dash-test-secret',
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

beforeEach(async () => {
  await clearKv();
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GET /api/dashboard/stats (#210)', () => {
  it('未登录返回 401', async () => {
    const res = await app.request('/api/dashboard/stats', {}, env);
    expect(res.status).toBe(401);
  });

  it('schedulerStatus 与 schedulerStatusHistory 均包含 lastRunAt、sent 与 sendResult 统计', async () => {
    const cookie = await loginCookie();

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-10T00:00:00.000Z',
      finishedAt: '2026-10-10T00:00:02.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '08',
      configuredHours: ['08'],
      inWindow: true,
      checkedCount: 3,
      matchedCount: 1,
      dedupedCount: 0,
      sentCount: 2,
      autoRenewedCount: 0,
      status: 'ok',
      reason: '发送到 3 个渠道，成功 2 / 失败 1',
      extra: {
        channelResults: {
          telegram: true,
          bark: true,
          webhook: false
        }
      }
    });

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-09T23:00:00.000Z',
      finishedAt: '2026-10-09T23:00:01.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '07',
      configuredHours: ['08'],
      inWindow: false,
      checkedCount: 3,
      matchedCount: 0,
      dedupedCount: 0,
      sentCount: 0,
      autoRenewedCount: 0,
      status: 'skipped',
      reason: '不在允许发送的小时内'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    const { schedulerStatus, schedulerStatusHistory } = body.data;
    expect(schedulerStatus).toBeTruthy();
    expect(schedulerStatus.lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.startedAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.sent).toBe(true);
    expect(schedulerStatus.sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });

    expect(schedulerStatusHistory).toHaveLength(2);
    expect(schedulerStatusHistory[0].lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatusHistory[0].sent).toBe(true);
    expect(schedulerStatusHistory[0].sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });
    expect(schedulerStatusHistory[1].lastRunAt).toBe('2026-10-09T23:00:00.000Z');
    expect(schedulerStatusHistory[1].sent).toBe(false);
    expect(schedulerStatusHistory[1].status).toBe('skipped');
  });

  it('到期当天 00:01 后仍计入 expiringSoon 与 upcomingRenewals，并返回折合固定开销与月历字段', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T02:00:00.000Z')); // 北京时间 10:00
    const cookie = await loginCookie();

    await subRepo.save(env, {
      id: 'today-sub',
      name: '今日到期订阅',
      isActive: true,
      autoRenew: false,
      expiryDate: '2026-10-09T16:00:00.000Z', // 北京时间 2026-10-10 00:00
      periodValue: 1,
      periodUnit: 'month',
      amount: 10,
      currency: 'CNY',
      url: 'https://example.com/manage'
    });
    await subRepo.save(env, {
      id: 'day-20-sub',
      name: '20天后年付',
      isActive: true,
      autoRenew: true,
      expiryDate: '2026-10-30T00:00:00.000Z',
      periodValue: 1,
      periodUnit: 'year',
      amount: 120,
      currency: 'CNY'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    expect(body.data.displayCurrency).toBe('CNY');
    expect(body.data.activeSubscriptions.expiringSoon).toBe(1);
    expect(body.data.upcomingRenewals).toHaveLength(1);
    expect(body.data.upcomingRenewals[0].daysUntilRenewal).toBe(0);
    expect(body.data.upcomingRenewals[0].autoRenew).toBe(false);
    expect(body.data.upcomingRenewals[0].url).toBe('https://example.com/manage');
    expect(body.data.upcomingRenewals30).toHaveLength(2);
    expect(body.data.upcoming30Total).toBeCloseTo(130, 2);
    expect(body.data.recurringExpense.monthly).toBeCloseTo(20, 2);
    expect(body.data.recurringExpense.yearly).toBeCloseTo(240, 2);
    expect(body.data.calendarSubscriptions).toHaveLength(2);
  });
});

describe('dashboardPage.html 模板回归检查', () => {
  it('不再硬编码 (UTC) 时区标签，具备转义、紧凑任务胶囊、月历与双视角分析', () => {
    expect(dashboardPageHtml).not.toContain('当前小时 / 配置时段（UTC）');
    expect(dashboardPageHtml).toContain('function escapeHtml(');
    expect(dashboardPageHtml).toContain('id="schedulerPill"');
    expect(dashboardPageHtml).toContain('id="calDaysGrid"');
    expect(dashboardPageHtml).toContain('data-breakdown-mode="recurring"');
    expect(dashboardPageHtml).toContain('expense-trend-up');
    expect(dashboardPageHtml).toContain('https://cdnjs.cloudflare.com/ajax/libs/tailwindcss/2.2.19/tailwind.min.css');
  });
});
