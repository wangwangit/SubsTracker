// @ts-check
/**
 * auth + currency 边界
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import {
  FALLBACK_RATES,
  convertToCNY,
  getDynamicRates,
  getUpcomingRenewals,
  getExpenseByCategory,
  calculateMonthlyExpense
} from '../../src/core/currency.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('convertToCNY', () => {
  // Frankfurter base=CNY 口径：1 CNY = rate 外币
  const rates = { CNY: 1, USD: 0.14, EUR: 0.125 };

  it('CNY 原样', () => {
    expect(convertToCNY(10, 'CNY', rates)).toBe(10);
  });

  it('USD 用 base=CNY 汇率换算 amount/rate', () => {
    expect(convertToCNY(14, 'USD', rates)).toBeCloseTo(100, 4);
    expect(convertToCNY(10, 'EUR', rates)).toBeCloseTo(80, 4);
  });

  it('FALLBACK_RATES 口径与 base=CNY 一致（TWD/USD/JPY 不倒置）', () => {
    // 100 TWD ≈ 22 CNY（不是 454 CNY）
    const twd = convertToCNY(100, 'TWD', FALLBACK_RATES);
    expect(twd).toBeGreaterThan(15);
    expect(twd).toBeLessThan(30);
    // 10 USD ≈ 72 CNY（不是 1.4 CNY）
    const usd = convertToCNY(10, 'USD', FALLBACK_RATES);
    expect(usd).toBeGreaterThan(60);
    expect(usd).toBeLessThan(85);
    // 1000 JPY ≈ 47 CNY
    const jpy = convertToCNY(1000, 'JPY', FALLBACK_RATES);
    expect(jpy).toBeGreaterThan(35);
    expect(jpy).toBeLessThan(65);
  });

  it('未知币种不抛错，返回原金额', () => {
    expect(convertToCNY(5, 'XYZ', rates)).toBe(5);
  });

  it('非正金额返回 0', () => {
    expect(convertToCNY(0, 'USD', rates)).toBe(0);
    expect(convertToCNY(-1, 'USD', rates)).toBe(0);
  });
});

describe('getDynamicRates', () => {
  it('API 失败时返回 FALLBACK', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    const rates = await getDynamicRates(env);
    expect(rates.CNY).toBe(1);
    expect(rates.USD).toBeLessThan(1);
    expect(rates.TWD).toBeGreaterThan(1);
  });

  it('API 成功时合并并缓存', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ rates: { USD: 0.141, EUR: 0.129 } })
    }));
    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.141);
    expect(rates.TWD).toBe(FALLBACK_RATES.TWD);
    // 第二次应走缓存，不再 fetch
    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 1 } }) };
    });
    const rates2 = await getDynamicRates(env);
    expect(called).toBe(0);
    expect(rates2.USD).toBe(0.141);
  });

  it('缓存过期且接口失败时优先沿用最近一次缓存汇率（stale-if-error）', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'SYSTEM_EXCHANGE_RATES_V2',
      JSON.stringify({
        ts: Date.now() - 48 * 3600 * 1000,
        rates: { CNY: 1, USD: 0.149, EUR: 0.131 }
      })
    );
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });

    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.149);
    expect(rates.EUR).toBe(0.131);
    expect(rates.TWD).toBe(FALLBACK_RATES.TWD);
  });

  it('API 返回缺少 rates 字段时不覆盖有效过期缓存', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'SYSTEM_EXCHANGE_RATES_V2',
      JSON.stringify({
        ts: Date.now() - 48 * 3600 * 1000,
        rates: { CNY: 1, USD: 0.148 }
      })
    );
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ error: 'temporarily unavailable' })
    }));

    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.148);
  });
});

describe('支出与即将续费边界', () => {
  it('到期当天 00:01 后仍保留在即将续费列表（daysUntilRenewal=0）', () => {
    vi.useFakeTimers();
    // 北京时间 2026-06-15 10:00:00
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const subs = [
      {
        id: 'today',
        name: '今日到期',
        isActive: true,
        expiryDate: '2026-06-14T16:00:00.000Z', // 北京时间 2026-06-15 00:00:00
        amount: 20,
        currency: 'CNY'
      }
    ];
    const upcoming = getUpcomingRenewals(subs, 'Asia/Shanghai');
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0].daysUntilRenewal).toBe(0);
  });

  it('支付记录优先使用 payment.currency 且跳过非法日期，纯分隔符分类归入未分类', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const rates = { CNY: 1, USD: 0.14 };
    const subs = [
      {
        id: 's1',
        name: 'Sub',
        currency: 'CNY',
        category: ' , / ',
        paymentHistory: [
          { date: '2026-06-10T00:00:00.000Z', amount: 14, currency: 'USD' },
          { date: 'invalid-date', amount: 999, currency: 'CNY' }
        ]
      }
    ];
    const monthly = calculateMonthlyExpense(subs, 'Asia/Shanghai', rates);
    expect(monthly.amount).toBeCloseTo(100, 4);
    const byCat = getExpenseByCategory(subs, 'Asia/Shanghai', rates);
    expect(byCat).toHaveLength(1);
    expect(byCat[0].category).toBe('未分类');
    expect(byCat[0].percentage).toBe(100);
  });
});

describe('JWT 边界', () => {
  it('空 token/secret → null', async () => {
    expect(await verifyJWT('', 's')).toBeNull();
    expect(await verifyJWT('a.b.c', '')).toBeNull();
  });

  it('格式错误 → null', async () => {
    expect(await verifyJWT('not-a-jwt', 's')).toBeNull();
  });
});
