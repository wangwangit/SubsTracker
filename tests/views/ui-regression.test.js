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

    it(`${name} 已注入主题资源且未残留 \${themeResources} 占位符`, () => {
      expect(html).not.toContain('${themeResources}');
      expect(html).toContain('html.dark body.bg-gray-100');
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

  it('已移除 30 秒轮询 /api/config 的死代码', () => {
    expect(configPage).not.toContain('timezoneCheckTimer');
  });
});

it('喵Push 沿用内置渠道密钥输入方式并链接到应用说明', () => {
  expect(configPage).toMatch(/type="text" id="meowpushKey"[^>]+autocomplete="new-password"/);
  expect(configPage).toMatch(/id="meowpushKey"[^>]*>\s*<div[^>]*>\s*<div id="meowpushConnect"/);
  expect(configPage).toMatch(/id="meowpushHelp"[^>]*>[^<]+。<a /);
  expect(configPage).toContain("iconUrl: 'https://dstatic.meowpush.com/third-party-res/icons/substracker.png'");
  expect(configPage).toMatch(/for="meowpushKey"[^>]*>推送密钥<\/label>/);
  expect(configPage).toMatch(/href="https:\/\/meowpush\.com\/"[^>]*>\s*<i[^>]*><\/i> 喵Push官网/);
  expect(configPage).toMatch(/href="https:\/\/docs\.meowpush\.com\/zh\/applications\/"[^>]*>了解更多<\/a>/);
});

it('喵Push 仅在 HTTPS 或本机 HTTP 显示授权入口', () => {
  const helper = configPage.match(/function canConnectMeowPush\(\) \{[\s\S]*?\n    \}/)?.[0];
  expect(helper).toBeTruthy();
  const supported = new Function('window', helper + '; return canConnectMeowPush();');
  for (const url of ['https://panel.test', 'http://localhost:8080', 'http://127.0.0.1', 'http://[::1]']) {
    const location = new URL(url);
    expect(supported({ location, origin: location.origin })).toBe(true);
  }
  expect(supported({ location: new URL('http://192.168.1.10:5700') })).toBe(false);
  expect(supported({ location: new URL('https://panel.test'), origin: 'null' })).toBe(false);
});

it('喵Push 授权使用部署来源，保留自定义端口，不携带设置路径或查询串', () => {
  const helper = configPage.match(/function meowpushWebsiteUrl\(\) \{[\s\S]*?\n    \}/)?.[0];
  expect(helper).toBeTruthy();
  const resolve = new Function('window', helper + '; return meowpushWebsiteUrl();');
  for (const href of [
    'https://example.org:9443/admin/config?tab=key#form', 'http://192.168.1.25:8787/',
    'http://127.0.0.2:8123/', 'https://[::1]:8443/', 'https://localhost.example.org/', 'https://dev.localhost/'
  ]) {
    const location = new URL(href);
    expect(resolve({ location })).toBe(location.origin);
  }
  for (const origin of [
    undefined, 'null', 'file:', 'ftp://example.org',
    'http://localhost', 'https://LOCALHOST:8787', 'http://127.0.0.1:8123', 'https://127.0.0.1'
  ]) {
    expect(resolve({ location: { origin } })).toBe('https://github.com/wangwangit/SubsTracker');
  }
});

describe('notifyLogsPage 回归检查', () => {
  it('渠道筛选器包含全部 12 个渠道（含喵Push）', () => {
    expect(notifyLogsPage).toContain('<option value="ntfy">ntfy</option>');
    expect(notifyLogsPage).toContain('<option value="meowpush">喵Push</option>');
    expect(notifyLogsPage).toContain('<option value="wpush">WPUSH</option>');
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
    expect(adminPage).not.toContain('colspan="6"');
    expect(adminPage).not.toMatch(/(?<![-\w])(?:min-w-\[|h-\[|text-orange-|shrink-0)\b/);
    expect(adminPage).not.toContain('// 美元');
  });
});
