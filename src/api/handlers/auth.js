import { generateJWT, verifyJWT, constantTimeEqual } from '../../core/auth.js';
import { getConfig } from '../../data/config.js';
import { getCookieValue, parseJsonObject } from '../utils.js';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 300; // 5 分钟

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim() || 'unknown';
  return 'unknown';
}

function buildAuthCookie(token) {
  return 'token=' + token + '; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=86400';
}

async function checkRateLimit(env, ip) {
  const key = `login_attempts:${ip}`;
  const raw = await env.SUBSCRIPTIONS_KV.get(key);
  const attempts = raw ? parseInt(raw, 10) : 0;
  return attempts >= MAX_LOGIN_ATTEMPTS;
}

async function recordFailedAttempt(env, ip) {
  const key = `login_attempts:${ip}`;
  const raw = await env.SUBSCRIPTIONS_KV.get(key);
  const attempts = (raw ? parseInt(raw, 10) : 0) + 1;
  await env.SUBSCRIPTIONS_KV.put(key, String(attempts), { expirationTtl: LOCKOUT_SECONDS });
  return attempts;
}

async function clearAttempts(env, ip) {
  await env.SUBSCRIPTIONS_KV.delete(`login_attempts:${ip}`);
}

async function handleLogin(request, env) {
  const ip = getClientIp(request);

  if (await checkRateLimit(env, ip)) {
    return new Response(
      JSON.stringify({ success: false, message: '登录尝试过多，请 5 分钟后再试' }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const parsed = await parseJsonObject(request);
  if (!parsed.ok) {
    return new Response(
      JSON.stringify({ success: false, message: '请求格式错误' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
  const body = parsed.data;
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';

  const config = await getConfig(env);
  const userOk = await constantTimeEqual(username, String(config.ADMIN_USERNAME || ''));
  const passOk = await constantTimeEqual(password, String(config.ADMIN_PASSWORD || ''));

  if (userOk && passOk) {
    await clearAttempts(env, ip);
    const token = await generateJWT(username, config.JWT_SECRET);

    return new Response(
      JSON.stringify({ success: true }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': buildAuthCookie(token)
        }
      }
    );
  }

  const attempts = await recordFailedAttempt(env, ip);
  const remaining = MAX_LOGIN_ATTEMPTS - attempts;
  const message = remaining > 0
    ? `用户名或密码错误（还可尝试 ${remaining} 次）`
    : '登录尝试过多，请 5 分钟后再试';

  return new Response(
    JSON.stringify({ success: false, message }),
    { status: remaining > 0 ? 200 : 429, headers: { 'Content-Type': 'application/json' } }
  );
}

function handleLogout() {
  return new Response('', {
    status: 302,
    headers: {
      'Location': '/',
      'Set-Cookie': 'token=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0'
    }
  });
}

async function getUserFromRequest(request, env, preloadedConfig = null) {
  const token = getCookieValue(request.headers.get('Cookie'), 'token');
  const config = preloadedConfig || (await getConfig(env));
  const payload = token ? await verifyJWT(token, config.JWT_SECRET) : null;
  const user =
    payload && payload.username === config.ADMIN_USERNAME ? payload : null;
  return { user, config };
}

export { handleLogin, handleLogout, getUserFromRequest, buildAuthCookie };
