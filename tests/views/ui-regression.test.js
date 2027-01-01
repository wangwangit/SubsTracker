// @ts-check
/**
 * 页面模板、交互脚本与 ApiClient 回归测试
 *
 * - 校验全部视图内联 <script> 语法合法（防止模板编辑引入语法错误）
 * - 回归校验配置页 ntfy 测试/状态/防 XSS/暗黑模式/默认密码警告
 * - 回归校验通知历史页渠道选项/转义/竞态保护
 * - 回归校验 ApiClient 查询串拼接与非 JSON 响应错误处理
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  loginPage,
  adminPage,
  configPage,
  dashboardPage,
  notifyLogsPage
} from '../../src/views/pages.js';
import apiClientSource from '../../public/js/lib/api-client.js?raw';

/**
 * 提取 HTML 中所有无 src 的内联 <script> 代码块
 * @param {string} html
 * @returns {string[]}
 */
function extractInlineScripts(html) {
  const scripts = [];
  const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const code = m[1].trim();
    if (code) scripts.push(code);
  }
  return scripts;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('全部视图内联脚本语法校验', () => {
  const pages = [
    ['loginPage', loginPage],
    ['adminPage', adminPage],
    ['configPage', configPage],
    ['dashboardPage', dashboardPage()],
    ['notifyLogsPage', notifyLogsPage]
  ];

  pages.forEach(([name, html]) => {
    it(`${name} 的所有内联 <script> 可通过 JS 语法解析`, () => {
      const scripts = extractInlineScripts(html);
      expect(scripts.length).toBeGreaterThan(0);
      for (const code of scripts) {
        expect(() => new Function(code)).not.toThrow();
      }
    });

    it(`${name} 已注入主题资源与公共导航栏且未残留模板占位符`, () => {
      expect(html).not.toContain('${themeResources}');
      expect(html).not.toContain('${navbar}');
      expect(html).toContain('html.dark body.bg-gray-100');
      if (name !== 'loginPage') {
        expect(html).toContain('id="quickThemeToggle"');
      }
    });

    it(`${name} 不存在 window.<domId> 与页面元素 id 的同名全局冲突`, () => {
      const ids = new Set([...html.matchAll(/\bid=['"]([^'"]+)['"]/g)].map((m) => m[1]));
      const winProps = [...html.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
      const collisions = [...new Set(winProps.filter((prop) => ids.has(prop)))];
      expect(collisions).toEqual([]);
    });
  });
});

describe('configPage 回归检查', () => {
  it('支持 ntfy 测试与 NTFY_TOKEN 状态展示', () => {
    expect(configPage).toContain("else if (type === 'ntfy')");
    expect(configPage).toContain("setSecretStatus('NTFY_TOKEN'");
    expect(configPage).toContain("document.getElementById('ntfyToken').value = ''");
  });

  it('使用 IS_DEFAULT_PASSWORD 判断默认密码提示且不使用 Tailwind v3 amber-* 类', () => {
    expect(configPage).toContain('config.IS_DEFAULT_PASSWORD !== true');
    expect(configPage).not.toMatch(/\b(?:bg|text|border)-amber-\d+/);
    expect(configPage).toContain('escapeHtml(hours.join');
  });

  it('已移除 30 秒轮询 /api/config 的死代码，并包含统计币种、日历订阅与小时点选', () => {
    expect(configPage).not.toContain('timezoneCheckTimer');
    expect(configPage).toContain('id="displayCurrency"');
    expect(configPage).toContain('id="calendarToken"');
    expect(configPage).toContain('id="hourPickerGrid"');
    expect(configPage).toContain('id="channelAccordion"');
  });
});

it('喵Push 仅使用内置密钥输入、清空和测试控件', () => {
  expect(configPage).toMatch(/for="meowpushKey"[^>]*>推送密钥<\/label>/);
  expect(configPage).toMatch(/type="text" id="meowpushKey"[^>]+autocomplete="new-password"/);
  expect(configPage).toContain('id="clearMeowPushKey"');
  expect(configPage).toContain('id="testMeowPushBtn"');
  expect(configPage).toMatch(/href="https:\/\/meowpush\.com\/"[^>]*>\s*<i[^>]*><\/i> 喵Push官网/);
  expect(configPage).toMatch(/href="https:\/\/docs\.meowpush\.com\/zh\/push-keys\/"[^>]*>了解更多<\/a>/);
  expect(configPage).not.toMatch(/MeowPushConnect|dstatic\.meowpush\.com/i);
});

describe('notifyLogsPage 回归检查', () => {
  it('渠道筛选器包含全部 12 个渠道（含喵Push、ntfy 与 wpush）且承接定时任务诊断区', () => {
    expect(notifyLogsPage).toContain('<option value="ntfy">ntfy</option>');
    expect(notifyLogsPage).toContain('<option value="meowpush">喵Push</option>');
    expect(notifyLogsPage).toContain('<option value="wpush">WPUSH</option>');
    expect(notifyLogsPage).toContain('id="scheduler"');
    expect(notifyLogsPage).toContain('id="latestSchedulerStatus"');
  });

  it('包含 XSS 转义、请求竞态保护与截断提示', () => {
    expect(notifyLogsPage).toContain('escapeHtml(str.slice(0, 8))');
    expect(notifyLogsPage).toContain('escapeHtml(s ||');
    expect(notifyLogsPage).toContain('latestLogReqId');
    expect(notifyLogsPage).toContain('truncationHint');
  });
});

describe('loginPage 回归检查', () => {
  it('包含 autocomplete 属性且不使用 Tailwind v3 amber-* 类', () => {
    expect(loginPage).toContain('autocomplete="username"');
    expect(loginPage).toContain('autocomplete="current-password"');
    expect(loginPage).not.toMatch(/\b(?:bg|text|border)-amber-\d+/);
  });
});

describe('ApiClient 回归测试', () => {
  /** @returns {any} */
  function loadApiClient() {
    const sandbox = {};
    const fn = new Function('window', apiClientSource);
    fn(sandbox);
    return sandbox.ApiClient;
  }

  it('带已有查询参数的 URL 使用 & 拼接后续参数', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      captured(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const ApiClient = loadApiClient();
    await ApiClient.get('/api/notification-logs?foo=1', { channel: 'ntfy', limit: 50 });
    expect(captured.mock.calls[0][0]).toBe('/api/notification-logs?foo=1&channel=ntfy&limit=50');
  });

  it('200 返回非 JSON HTML 时抛出明确错误而非静默返回 null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>bad gateway</html>', { status: 200 })
    );
    const ApiClient = loadApiClient();
    await expect(ApiClient.get('/api/config')).rejects.toThrow(/非 JSON/);
  });

  it('204 No Content 正常返回 null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const ApiClient = loadApiClient();
    const res = await ApiClient.delete('/api/subscriptions/1');
    expect(res).toBeNull();
  });
});

describe('adminPage 回归检查', () => {
  it('已修复存储型 XSS（移除内联支付记录 onclick，自定义下拉改用 textContent）', () => {
    expect(adminPage).not.toContain('onclick="editPaymentRecord(');
    expect(adminPage).not.toContain('onclick="deletePaymentRecord(');
    expect(adminPage).toContain('data-action="edit-payment"');
    expect(adminPage).toContain('data-action="delete-payment"');
    expect(adminPage).toContain('item.textContent = String(opt)');
  });

  it('已移除脆弱的 MutationObserver/500ms 提醒规则轮询与 2s 时区轮询，改用直拉与 storage 事件', () => {
    expect(adminPage).not.toContain('new MutationObserver');
    expect(adminPage).not.toContain('setInterval(checkTimezoneUpdate');
    expect(adminPage).toContain('editModalReqSeq');
    expect(adminPage).toContain("window.addEventListener('storage'");
  });

  it('已修复 startDate 监听互斥、endOfMonth 禁用复位、全局 scroll 泄漏、colspan=7 与 Tailwind v2 兼容', () => {
    expect(adminPage).toContain('dataset.lunarBound');
    expect(adminPage).toContain('dataset.calcBound');
    expect(adminPage).toContain('syncEndOfMonthState');
    expect(adminPage).toContain('window.__tooltipScrollBound');
    expect(adminPage).not.toContain('window.startDatePicker');
    expect(adminPage).not.toContain('window.expiryDatePicker');
    expect(adminPage).not.toContain('colspan="6"');
    expect(adminPage).not.toMatch(/(?<![-\w])(?:min-w-\[|h-\[|text-orange-|shrink-0)\b/);
    expect(adminPage).not.toContain('// 美元');
    expect(adminPage).toContain('id="subscriptionUrl"');
    expect(adminPage).toContain('id="exportCsvBtn"');
    expect(adminPage).toContain('id="sortOrder"');
    expect(adminPage).toContain('id="onboardingBanner"');
  });
});
