import { MS_PER_DAY, getCurrentTimeInTimezone, getDaysBetween, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 兜底汇率配置（单位：1 CNY 可兑换的外币数量，与 Frankfurter ?base=CNY 返回口径一致）
// 当汇率接口不可用或缺少特定币种（如 ECB 未收录的 TWD）时使用
const FALLBACK_RATES = {
  'CNY': 1,
  'USD': 0.1389,
  'HKD': 1.087,
  'TWD': 4.545,
  'JPY': 21.28,
  'EUR': 0.1282,
  'GBP': 0.1099,
  'KRW': 192.31,
  'TRY': 5.0
};

async function getDynamicRates(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_V2';
  const CACHE_TTL = 86400000; // 24小时
  let staleRates = null;

  try {
    const cached = await env.SUBSCRIPTIONS_KV.get(CACHE_KEY, { type: 'json' });
    if (cached && cached.rates && typeof cached.rates === 'object') {
      if (cached.ts && (Date.now() - cached.ts < CACHE_TTL)) {
        return cached.rates;
      }
      // 保留过期缓存作为二级兜底（stale-if-error），主接口临时故障时避免回退到静态默认值
      staleRates = {
        ...FALLBACK_RATES,
        ...cached.rates,
        'CNY': 1
      };
    }

    const fetchInit = {};
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchInit.signal = AbortSignal.timeout(5000);
      }
    } catch {
      /* ignore */
    }
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=CNY', fetchInit);
    if (response.ok) {
      const data = await response.json();
      if (data && data.rates && typeof data.rates === 'object') {
        const newRates = {
          ...FALLBACK_RATES,
          ...data.rates,
          'CNY': 1
        };

        await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
          ts: Date.now(),
          rates: newRates
        }));

        return newRates;
      }
      console.warn('[汇率] API 返回数据缺少有效 rates');
    } else {
      console.warn(
        `[汇率] API 请求失败 (HTTP ${response.status})，${staleRates ? '沿用最近缓存汇率' : '使用兜底汇率'}`
      );
    }
  } catch (error) {
    console.error('[汇率] 获取过程出错:', error);
  }
  return staleRates || FALLBACK_RATES;
}

function convertToCNY(amount, currency, rates) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const code = String(currency || 'CNY').trim().toUpperCase();
  if (code === 'CNY') return num;
  const rate = rates && rates[code];
  if (!Number.isFinite(rate) || rate <= 0) return num;
  return num / rate;
}

function convertCurrency(amount, fromCurrency, toCurrency = 'CNY', rates) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const from = String(fromCurrency || 'CNY').trim().toUpperCase();
  const to = String(toCurrency || 'CNY').trim().toUpperCase();
  if (from === to) return num;
  const cny = convertToCNY(num, from, rates);
  if (to === 'CNY') return cny;
  const targetRate = rates && rates[to];
  if (!Number.isFinite(targetRate) || targetRate <= 0) return cny;
  return cny * targetRate;
}

function normalizeSubscriptionMonthlyCost(sub, displayCurrency = 'CNY', rates) {
  if (!sub || sub.amount === null || sub.amount === undefined || sub.amount === '') return 0;
  const num = Number(sub.amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const converted = convertCurrency(num, sub.currency || 'CNY', displayCurrency, rates);
  const periodValue = Number(sub.periodValue);
  const safeValue = Number.isFinite(periodValue) && periodValue > 0 ? periodValue : 1;
  const periodUnit = sub.periodUnit || 'month';
  if (periodUnit === 'day') return (converted * (365 / 12)) / safeValue;
  if (periodUnit === 'year') return converted / (safeValue * 12);
  return converted / safeValue;
}

function calculateRecurringExpense(subscriptions, displayCurrency = 'CNY', rates) {
  let monthly = 0;
  let activePricedCount = 0;
  (subscriptions || []).forEach(sub => {
    if (!sub || sub.isActive === false) return;
    const cost = normalizeSubscriptionMonthlyCost(sub, displayCurrency, rates);
    if (cost > 0) {
      monthly += cost;
      activePricedCount++;
    }
  });
  return {
    monthly,
    yearly: monthly * 12,
    activePricedCount
  };
}

function getRecurringExpenseByType(subscriptions, displayCurrency = 'CNY', rates) {
  const typeMap = {};
  let total = 0;
  (subscriptions || []).forEach(sub => {
    if (!sub || sub.isActive === false) return;
    const monthly = normalizeSubscriptionMonthlyCost(sub, displayCurrency, rates);
    if (monthly <= 0) return;
    const annual = monthly * 12;
    const type = sub.customType || '未分类';
    typeMap[type] = (typeMap[type] || 0) + annual;
    total += annual;
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      monthlyAmount: amount / 12,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getRecurringExpenseByCategory(subscriptions, displayCurrency = 'CNY', rates) {
  const categoryMap = {};
  let total = 0;
  (subscriptions || []).forEach(sub => {
    if (!sub || sub.isActive === false) return;
    const monthly = normalizeSubscriptionMonthlyCost(sub, displayCurrency, rates);
    if (monthly <= 0) return;
    const annual = monthly * 12;
    const split = sub.category
      ? String(sub.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
      : [];
    const categories = split.length > 0 ? split : ['未分类'];
    categories.forEach(category => {
      categoryMap[category] = (categoryMap[category] || 0) + annual / categories.length;
    });
    total += annual;
  });

  return Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      monthlyAmount: amount / 12,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function calculateMonthlyExpense(subscriptions, timezone, rates, displayCurrency = 'CNY') {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
        amount += convertCurrency(payment.amount, payment.currency || sub.currency, displayCurrency, rates);
      }
    });
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
        lastMonthAmount += convertCurrency(payment.amount, payment.currency || sub.currency, displayCurrency, rates);
      }
    });
  });

  let trend = 0;
  let trendDirection = 'flat';
  if (lastMonthAmount > 0) {
    trend = Math.round(((amount - lastMonthAmount) / lastMonthAmount) * 100);
    if (trend > 0) trendDirection = 'up';
    else if (trend < 0) trendDirection = 'down';
  } else if (amount > 0) {
    trend = 100;
    trendDirection = 'up';
  }
  return { amount, trend: Math.abs(trend), trendDirection };
}

function calculateYearlyExpense(subscriptions, timezone, rates, displayCurrency = 'CNY') {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        amount += convertCurrency(payment.amount, payment.currency || sub.currency, displayCurrency, rates);
      }
    });
  });

  const monthlyAverage = amount / parts.month;
  return { amount, monthlyAverage };
}

function getRecentPayments(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  const sevenDaysAgo = new Date(now.getTime() - 7 * MS_PER_DAY);
  const recentPayments = [];
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      if (paymentDate >= sevenDaysAgo && paymentDate <= now) {
        recentPayments.push({
          id: sub.id,
          name: sub.name,
          amount: payment.amount,
          currency: payment.currency || sub.currency || 'CNY',
          customType: sub.customType,
          paymentDate: payment.date,
          note: payment.note
        });
      }
    });
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone, windowDays = 7) {
  const now = getCurrentTimeInTimezone(timezone);
  return subscriptions
    .filter(sub => {
      if (!sub || !sub.isActive || !sub.expiryDate) return false;
      const renewalDate = new Date(sub.expiryDate);
      if (Number.isNaN(renewalDate.getTime())) return false;
      const days = getDaysBetween(now, renewalDate, timezone);
      return days >= 0 && days <= windowDays;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = getDaysBetween(now, renewalDate, timezone);
      return {
        id: sub.id,
        name: sub.name,
        amount: sub.amount || 0,
        currency: sub.currency || 'CNY',
        customType: sub.customType,
        renewalDate: sub.expiryDate,
        daysUntilRenewal,
        autoRenew: sub.autoRenew !== false,
        url: sub.url || '',
        periodValue: sub.periodValue || 1,
        periodUnit: sub.periodUnit || 'month'
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates, displayCurrency = 'CNY') {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const type = sub.customType || '未分类';
        const amountConverted = convertCurrency(payment.amount, payment.currency || sub.currency, displayCurrency, rates);
        typeMap[type] = (typeMap[type] || 0) + amountConverted;
        total += amountConverted;
      }
    });
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getExpenseByCategory(subscriptions, timezone, rates, displayCurrency = 'CNY') {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const split = sub.category
          ? String(sub.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
          : [];
        const categories = split.length > 0 ? split : ['未分类'];
        const amountConverted = convertCurrency(payment.amount, payment.currency || sub.currency, displayCurrency, rates);

        categories.forEach(category => {
          categoryMap[category] = (categoryMap[category] || 0) + amountConverted / categories.length;
        });
        total += amountConverted;
      }
    });
  });

  return Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

export {
  FALLBACK_RATES,
  getDynamicRates,
  convertToCNY,
  convertCurrency,
  normalizeSubscriptionMonthlyCost,
  calculateRecurringExpense,
  getRecurringExpenseByType,
  getRecurringExpenseByCategory,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
};
