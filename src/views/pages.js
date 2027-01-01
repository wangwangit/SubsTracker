// 页面模板 - 使用 text import 避免嵌套模板字面量问题
import themeResourcesHtml from './theme-resources.html';
import navbarHtml from './partials/navbar.html';
import loginPageHtml from './loginPage.html';
import adminPageHtml from './adminPage.html';
import configPageHtml from './configPage.html';
import dashboardPageHtml from './dashboardPage.html';
import notifyLogsPageHtml from './notifyLogsPage.html';

function renderNavbar(activeKey) {
  const keys = ['dashboard', 'admin', 'notify-logs', 'config'];
  const tokens = {
    dashboard: ['navDashboardClass', 'mobileDashboardClass'],
    admin: ['navAdminClass', 'mobileAdminClass'],
    'notify-logs': ['navLogsClass', 'mobileLogsClass'],
    config: ['navConfigClass', 'mobileConfigClass']
  };
  let html = navbarHtml;
  for (const key of keys) {
    const [deskToken, mobToken] = tokens[key];
    const deskCls = key === activeKey ? 'nav-link-active' : '';
    const mobCls = key === activeKey ? 'mobile-nav-active' : '';
    html = html
      .replace(new RegExp('\\$\\{' + deskToken + '\\}', 'g'), () => deskCls)
      .replace(new RegExp('\\$\\{' + mobToken + '\\}', 'g'), () => mobCls);
  }
  return html;
}

// 注入公共主题资源与导航栏（函数替换器避免 $& / $' 特殊替换序列污染）
function renderPage(html, activeNav) {
  let out = html.replace(/\$\{themeResources\}/g, () => themeResourcesHtml);
  if (activeNav) {
    const nav = renderNavbar(activeNav);
    out = out.replace(/\$\{navbar\}/g, () => nav);
  }
  return out;
}

const loginPage = renderPage(loginPageHtml, null);
const adminPage = renderPage(adminPageHtml, 'admin');
const configPage = renderPage(configPageHtml, 'config');
const notifyLogsPage = renderPage(notifyLogsPageHtml, 'notify-logs');
const dashboardPageRendered = renderPage(dashboardPageHtml, 'dashboard');

function dashboardPage() {
  return dashboardPageRendered;
}

export { loginPage, adminPage, configPage, dashboardPage, notifyLogsPage };
