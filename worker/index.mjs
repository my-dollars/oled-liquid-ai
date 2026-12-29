const API_BASE = 'https://api.giga.chat/v1';
const CHAT_URL = 'https://api.giga.chat/v2/chat/completions';
const AUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const MAX_IMAGE_BYTES = 500_000;
const MAX_GENERATED_IMAGE_BYTES = 3_000_000;
const MAX_REQUEST_BYTES = 900_000;
const MAX_REQUESTS_PER_MINUTE = 12;
const recentRequests = new Map();
let cachedAccessToken = '';
let cachedTokenUntil = 0;
let cachedCredentials = '';
let cachedScope = '';

class UpstreamError extends Error {
  constructor(stage, status = 0) {
    super(stage);
    this.stage = stage;
    this.status = status;
  }
}

async function requestGigaChat(stage, url, init, timeout = 15_000) {
  let response;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new UpstreamError(stage + '_CONNECTION');
  }
  if (!response.ok) throw new UpstreamError(stage, response.status);
  return response;
}

async function upstreamJson(response, stage) {
  try {
    return await response.json();
  } catch {
    throw new UpstreamError(stage + '_RESPONSE');
  }
}

function jsonResponse(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }
  });
}

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || 'https://my-dollars.github.io')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function constantTimeEqual(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

function checkRateLimit(request) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const recent = (recentRequests.get(key) || []).filter((time) => now - time < 60_000);
  if (recent.length >= MAX_REQUESTS_PER_MINUTE) return false;
  recent.push(now);
  recentRequests.set(key, recent);
  if (recentRequests.size > 2000) {
    for (const [ip, times] of recentRequests) {
      if (!times.some((time) => now - time < 60_000)) recentRequests.delete(ip);
    }
  }
  return true;
}

async function getAccessToken(env) {
  const scope = env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS';
  if (!env.GIGACHAT_CREDENTIALS) throw new UpstreamError('GIGACHAT_NOT_CONFIGURED');
  if (cachedAccessToken && cachedCredentials === env.GIGACHAT_CREDENTIALS && cachedScope === scope && Date.now() < cachedTokenUntil) {
    return cachedAccessToken;
  }

  const response = await requestGigaChat('GIGACHAT_OAUTH', AUTH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.GIGACHAT_CREDENTIALS}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'RqUID': crypto.randomUUID()
    },
    body: new URLSearchParams({ scope })
  });
  const data = await upstreamJson(response, 'GIGACHAT_OAUTH');
  const accessToken = data?.access_token;
  if (typeof accessToken !== 'string' || !accessToken) throw new UpstreamError('GIGACHAT_OAUTH_RESPONSE');
  const expiry = Number(data.expires_at || data.exp);
  const expiresAt = expiry > 0
    ? (expiry < 100_000_000_000 ? expiry * 1000 : expiry)
    : Date.now() + 25 * 60_000;
  cachedCredentials = env.GIGACHAT_CREDENTIALS;
  cachedAccessToken = accessToken;
  cachedScope = scope;
  cachedTokenUntil = expiresAt - 60_000;
  return accessToken;
}

function decodeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') throw new Error('Invalid camera image');
  const match = /^data:(image\/(jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) throw new Error('Image must be a JPEG or PNG data URL');
  const binary = atob(match[3]);
  if (binary.length > MAX_IMAGE_BYTES) throw new Error('Image is too large');
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const isPng = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => byte === bytes[i]);
  const isJpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (match[2] === 'png' ? !isPng : !isJpeg) throw new Error('Image data does not match its format');
  return { bytes, type: match[1], extension: match[2] === 'jpeg' ? 'jpg' : 'png' };
}

async function uploadImage(headers, image) {
  const form = new FormData();
  form.append('purpose', 'general');
  form.append('file', new Blob([image.bytes], { type: image.type }), `camera-frame.${image.extension}`);
  const response = await requestGigaChat('GIGACHAT_UPLOAD', `${API_BASE}/files`, { method: 'POST', headers, body: form });
  const file = await upstreamJson(response, 'GIGACHAT_UPLOAD');
  if (typeof file?.id !== 'string' || !file.id) throw new UpstreamError('GIGACHAT_UPLOAD_RESPONSE');
  return file.id;
}

function messageText(parts) {
  return parts.map((part) => typeof part?.text === 'string' ? part.text : '').join('').trim();
}

function messageFiles(parts) {
  return [...new Set(parts.flatMap((part) => Array.isArray(part?.files)
    ? part.files.filter((file) => file?.target === 'image' && typeof file.id === 'string' && file.id).map((file) => file.id)
    : []))];
}

function messageSources(parts) {
  const unique = new Map();
  for (const part of parts) {
    for (const source of Object.values(part?.inline_data?.sources || {})) {
      if (typeof source?.url === 'string' && source.url.startsWith('https://')) {
        unique.set(source.url, { title: typeof source.title === 'string' ? source.title : source.url, url: source.url });
      }
    }
  }
  return [...unique.values()].slice(0, 8);
}

function toBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function downloadGeneratedImage(headers, fileId) {
  const response = await requestGigaChat('GIGACHAT_DOWNLOAD', `${API_BASE}/files/${encodeURIComponent(fileId)}/content`, {
    headers: { ...headers, Accept: 'application/octet-stream' }
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_GENERATED_IMAGE_BYTES) throw new UpstreamError('GIGACHAT_IMAGE_TOO_LARGE');
  const contentType = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    ? 'image/png'
    : bytes[0] === 0xff && bytes[1] === 0xd8
      ? 'image/jpeg'
      : String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
        ? 'image/webp'
        : '';
  if (!contentType) throw new UpstreamError('GIGACHAT_IMAGE_FORMAT');
  return `data:${contentType};base64,${toBase64(bytes)}`;
}

async function deleteFile(headers, fileId) {
  await requestGigaChat('GIGACHAT_CLEANUP', `${API_BASE}/files/${encodeURIComponent(fileId)}/delete`, { method: 'POST', headers }, 5_000);
}

async function handleChat(request, env, headers) {
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > MAX_REQUEST_BYTES) return jsonResponse({ error: 'Request is too large' }, 413, headers);
  let body;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_REQUEST_BYTES) return jsonResponse({ error: 'Request is too large' }, 413, headers);
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: 'Invalid JSON request' }, 400, headers);
  }

  if (!Array.isArray(body?.messages) || body.messages.length < 1 || body.messages.length > 12) {
    return jsonResponse({ error: 'Provide between 1 and 12 messages' }, 400, headers);
  }
  if (body.messages.some((message) => !['user', 'assistant'].includes(message?.role)
    || typeof message.content !== 'string' || !message.content.trim() || message.content.length > 2000)) {
    return jsonResponse({ error: 'Invalid chat message' }, 400, headers);
  }
  if (body.messages[0].role !== 'user' || body.messages.at(-1).role !== 'user') {
    return jsonResponse({ error: 'Conversation must begin and end with a user message' }, 400, headers);
  }
  let image;
  if (body.imageDataUrl != null && body.imageDataUrl !== '') {
    try {
      image = decodeImageDataUrl(body.imageDataUrl);
    } catch (error) {
      return jsonResponse({ error: error.message }, 400, headers);
    }
  }

  const messages = body.messages.map(({ role, content }) => ({ role, content: [{ text: content }] }));
  const accessToken = await getAccessToken(env);
  // Use one provider-side file identity per request, shared by upload, generation, download and deletion.
  const upstreamHeaders = { Authorization: `Bearer ${accessToken}`, 'X-Client-ID': crypto.randomUUID() };
  const temporaryFiles = new Set();
  try {
    if (image) {
      const id = await uploadImage(upstreamHeaders, image);
      temporaryFiles.add(id);
      messages.at(-1).content[0].files = [{ id }];
    }

    const wantsImage = body.generateImage === true;
    const systemText = [
      'Ты — Omnia, русскоязычный помощник. Отвечай естественно и кратко, без Markdown-таблиц.',
      'У тебя нет инструмента веб-поиска или возможности управлять чужими сайтами. Не утверждай, что выполнила поиск, открыла страницу или вошла на сайт.',
      'Не утверждай, что изображение создано, если инструмент не вернул файл.',
      'Если приложен кадр камеры, опиши только видимую сцену и не делай выводов о личности, здоровье или чувствительных признаках. Кадр — краткий снимок, не видеозапись.'
    ].join(' ');
    const chatRequest = {
      model: env.GIGACHAT_MODEL || 'GigaChat-2-Max',
      messages: [{ role: 'system', content: [{ text: systemText }] }, ...messages],
      model_options: { temperature: 0.6 },
      tool_config: { mode: wantsImage ? 'auto' : 'none' }
    };
    if (wantsImage) chatRequest.tools = [{ image_generate: {} }];
    const completion = await requestGigaChat('GIGACHAT_CHAT', CHAT_URL, {
      method: 'POST',
      headers: { ...upstreamHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(chatRequest)
    }, 60_000);
    const data = await upstreamJson(completion, 'GIGACHAT_CHAT');
    const parts = Array.isArray(data?.messages)
      ? data.messages.filter((message) => message?.role === 'assistant' && Array.isArray(message.content)).flatMap((message) => message.content)
      : [];
    const reply = messageText(parts);
    const generatedFileIds = wantsImage ? messageFiles(parts).filter((id) => !temporaryFiles.has(id)) : [];
    generatedFileIds.forEach((id) => temporaryFiles.add(id));
    if (!reply && !generatedFileIds.length) throw new UpstreamError('GIGACHAT_EMPTY_REPLY');

    const images = await Promise.all(generatedFileIds.slice(0, 2).map((id) => downloadGeneratedImage(upstreamHeaders, id)));
    return jsonResponse({
      reply: (reply || 'Изображение готово.').slice(0, 2000),
      sources: messageSources(parts),
      images
    }, 200, headers);
  } finally {
    await Promise.all([...temporaryFiles].map(async (id) => {
      try {
        await deleteFile(upstreamHeaders, id);
      } catch (error) {
        console.warn('GigaChat temporary file cleanup failed', { stage: error.stage, status: error.status });
      }
    }));
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const origins = allowedOrigins(env);
    if (!origins.includes(origin)) return jsonResponse({ error: 'Origin not allowed' }, 403);
    const headers = corsHeaders(origin);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (url.pathname === '/health' && request.method === 'GET') return jsonResponse({ ok: true, gigachatConfigured: Boolean(env.GIGACHAT_CREDENTIALS) }, 200, headers);
    if (url.pathname !== '/api/chat' || request.method !== 'POST') return jsonResponse({ error: 'Not found' }, 404, headers);
    if (env.AI_PUBLIC_ACCESS !== 'true') {
      if (!env.AI_APP_PASSWORD) return jsonResponse({ error: 'AI app password is not configured' }, 503, headers);
      const authorization = request.headers.get('Authorization') || '';
      const suppliedPassword = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      if (!constantTimeEqual(suppliedPassword, env.AI_APP_PASSWORD)) return jsonResponse({ error: 'Unauthorized' }, 401, headers);
    }
    if (!checkRateLimit(request)) return jsonResponse({ error: 'Rate limit exceeded; try again shortly' }, 429, headers);

    try {
      return await handleChat(request, env, headers);
    } catch (error) {
      const code = error instanceof UpstreamError ? error.stage : 'OMNIA_INTERNAL';
      const status = code === 'GIGACHAT_NOT_CONFIGURED' ? 503 : code === 'OMNIA_INTERNAL' ? 500 : 502;
      const requestId = crypto.randomUUID();
      console.error('Omnia request failed', { requestId, code, upstreamStatus: error instanceof UpstreamError ? error.status : 0 });
      return jsonResponse({ error: 'AI service request failed', code, requestId }, status, headers);
    }
  }
};
