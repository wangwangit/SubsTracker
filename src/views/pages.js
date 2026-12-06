// 页面模板 - 使用 text import 避免嵌套模板字面量问题
import themeResourcesHtml from './theme-resources.html';
import loginPageHtml from './loginPage.html';
import adminPageHtml from './adminPage.html';
import configPageHtml from './configPage.html';
import dashboardPageHtml from './dashboardPage.html';
import notifyLogsPageHtml from './notifyLogsPage.html';

// themeResources 需要注入到每个页面模板中（函数替换器避免 $& / $' 特殊替换序列污染）
function injectTheme(html) {
  return html.replace(/\$\{themeResources\}/g, () => themeResourcesHtml);
}

const loginPage = injectTheme(loginPageHtml);
const adminPage = injectTheme(adminPageHtml);
const configPage = injectTheme(configPageHtml);
const notifyLogsPage = injectTheme(notifyLogsPageHtml);
const dashboardPageRendered = injectTheme(dashboardPageHtml);

function dashboardPage() {
  return dashboardPageRendered;
}

export { loginPage, adminPage, configPage, dashboardPage, notifyLogsPage };
