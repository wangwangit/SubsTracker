// @ts-check
import { constantTimeEqual } from '../../core/auth.js';
import { parseJsonObject } from '../utils.js';
import { sendNotificationToAllChannels } from '../../services/notify/index.js';

async function handleThirdPartyNotify(request, env, config, url) {
  const path = url.pathname.slice(4);
  if (path !== '/notify' && !path.startsWith('/notify/')) return null;

  let tokenFromPath = '';
  if (path.startsWith('/notify/')) {
    const rawSeg = path.slice('/notify/'.length).split('/')[0] || '';
    if (rawSeg) {
      try {
        tokenFromPath = decodeURIComponent(rawSeg).trim();
      } catch {
        tokenFromPath = rawSeg.trim();
      }
    }
  }
  const authHeader = request.headers.get('Authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const tokenFromHeader = bearerMatch ? bearerMatch[1].trim() : '';
  const tokenFromQuery = (url.searchParams.get('token') || '').trim();
  const providedToken = tokenFromPath || tokenFromHeader || tokenFromQuery;
  const expectedToken = typeof config.THIRD_PARTY_API_TOKEN === 'string'
    ? config.THIRD_PARTY_API_TOKEN.trim()
    : '';

  if (!expectedToken) {
    return new Response(
      JSON.stringify({ message: '第三方 API 已禁用，请在后台配置访问令牌后使用' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const tokenOk = providedToken ? await constantTimeEqual(providedToken, expectedToken) : false;
  if (!tokenOk) {
    return new Response(
      JSON.stringify({ message: '访问未授权，令牌无效或缺失' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (request.method !== 'POST') {
    return new Response(
      JSON.stringify({ message: '仅支持 POST 请求' }),
      { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } }
    );
  }

  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return new Response(
        JSON.stringify({ message: '请求体不是合法 JSON 对象' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const body = parsed.data;

    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : '第三方通知';
    const content = typeof body.content === 'string' ? body.content : '';

    if (!content.trim()) {
      return new Response(
        JSON.stringify({ message: '缺少必填参数 content' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const bodyTagsRaw = Array.isArray(body.tags)
      ? body.tags
      : typeof body.tags === 'string'
        ? body.tags.split(/[,，\s]+/)
        : [];
    const bodyTags = Array.isArray(bodyTagsRaw)
      ? bodyTagsRaw
          .filter((tag) => typeof tag === 'string' && tag.trim().length > 0)
          .map((tag) => tag.trim())
      : [];

    const dispatchResult = await sendNotificationToAllChannels(title, content, config, '[第三方API]', {
      env,
      subId: 'thirdparty',
      ruleId: 'thirdparty',
      metadata: { tags: bodyTags }
    });

    if (dispatchResult.attempted === 0) {
      return new Response(
        JSON.stringify({
          message: '发送失败：未启用任何通知渠道',
          response: { errcode: 1, errmsg: 'no_enabled_channels' }
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (dispatchResult.successCount === 0) {
      return new Response(
        JSON.stringify({
          message: '发送失败：所有已启用通知渠道均发送失败',
          response: {
            errcode: 1,
            errmsg: 'all_channels_failed',
            channelResults: dispatchResult.channelResults
          }
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        message: '发送成功',
        response: {
          errcode: 0,
          errmsg: 'ok',
          msgid: 'MSGID' + Date.now(),
          successCount: dispatchResult.successCount,
          failedCount: dispatchResult.failedCount,
          channelResults: dispatchResult.channelResults
        }
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[第三方API] 发送通知失败:', error);
    return new Response(
      JSON.stringify({
        message: '发送失败',
        response: {
          errcode: 1,
          errmsg: error && error.message ? error.message : String(error)
        }
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { handleThirdPartyNotify };
