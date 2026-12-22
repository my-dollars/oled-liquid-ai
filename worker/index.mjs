const API_BASE = 'https://api.giga.chat/v1';
const AUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const MAX_IMAGE_BYTES = 500_000;
const MAX_GENERATED_IMAGE_BYTES = 3_000_000;
const MAX_REQUEST_BYTES = 900_000;
const MAX_REQUESTS_PER_MINUTE = 12;
const recentRequests = new Map();
let cachedAccessToken = '';
let cachedTokenUntil = 0;
let cachedCredentials = '';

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
  if (!env.GIGACHAT_CREDENTIALS) throw new Error('GigaChat credentials are not configured');
  if (cachedAccessToken && cachedCredentials === env.GIGACHAT_CREDENTIALS && Date.now() < cachedTokenUntil) {
    return cachedAccessToken;
  }

  const response = await fetch(AUTH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.GIGACHAT_CREDENTIALS}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'RqUID': crypto.randomUUID()
    },
    body: new URLSearchParams({ scope: env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS' })
  });
  if (!response.ok) throw new Error(`GigaChat authentication failed (${response.status})`);
  const data = await response.json();
  const accessToken = data.access_token || data.tok;
  if (!accessToken) throw new Error('GigaChat returned no access token');
  const expiry = Number(data.expires_at || data.exp);
  const expiresAt = expiry > 0
    ? (expiry < 100_000_000_000 ? expiry * 1000 : expiry)
    : Date.now() + 25 * 60_000;
  cachedCredentials = env.GIGACHAT_CREDENTIALS;
  cachedAccessToken = accessToken;
  cachedTokenUntil = expiresAt - 60_000;
  return accessToken;
}

function decodeImageDataUrl(dataUrl) {
  const match = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!match) throw new Error('Image must be a JPEG, PNG, or WebP data URL');
  const binary = atob(match[1]);
  if (binary.length > MAX_IMAGE_BYTES) throw new Error('Image is too large');
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function uploadImage(accessToken, imageDataUrl) {
  const bytes = decodeImageDataUrl(imageDataUrl);
  const form = new FormData();
  form.append('purpose', 'general');
  form.append('file', new Blob([bytes], { type: imageDataUrl.slice(5, imageDataUrl.indexOf(';')) }), 'camera-frame.jpg');
  const response = await fetch(`${API_BASE}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form
  });
  if (!response.ok) throw new Error(`GigaChat image upload failed (${response.status})`);
  const file = await response.json();
  if (!file.id) throw new Error('GigaChat image upload returned no file ID');
  return file.id;
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.map((part) => part.text || '').join('');
}

function messageFiles(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.flatMap((part) => Array.isArray(part.files)
    ? part.files.map((file) => file.id).filter(Boolean)
    : []);
}

function messageSources(message) {
  if (!Array.isArray(message?.content)) return [];
  const unique = new Map();
  for (const part of message.content) {
    const sources = part.inline_data?.sources;
    for (const source of Object.values(sources || {})) {
      if (source?.url?.startsWith('https://')) {
        unique.set(source.url, { title: source.title || source.url, url: source.url });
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

async function downloadGeneratedImage(accessToken, fileId) {
  const response = await fetch(`${API_BASE}/files/${encodeURIComponent(fileId)}/content`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/octet-stream' }
  });
  if (!response.ok) throw new Error(`GigaChat image download failed (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_GENERATED_IMAGE_BYTES) throw new Error('Generated image is too large');
  const declaredType = response.headers.get('Content-Type') || '';
  const contentType = declaredType.startsWith('image/')
    ? declaredType.split(';')[0]
    : bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      ? 'image/png'
      : bytes[0] === 0xff && bytes[1] === 0xd8
        ? 'image/jpeg'
        : String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
          ? 'image/webp'
          : '';
  if (!contentType) throw new Error('GigaChat returned an unrecognized image file');
  return `data:${contentType};base64,${toBase64(bytes)}`;
}

async function deleteFile(accessToken, fileId) {
  const form = new FormData();
  form.append('file', fileId);
  await fetch(`${API_BASE}/files/${encodeURIComponent(fileId)}/delete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form
  });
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

  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 12) {
    return jsonResponse({ error: 'Provide between 1 and 12 messages' }, 400, headers);
  }
  const messages = body.messages.map((message) => {
    if (!['user', 'assistant'].includes(message.role) || typeof message.content !== 'string' || message.content.length > 2000) {
      throw new Error('Invalid chat message');
    }
    return { role: message.role, content: message.content };
  });
  if (messages.some((message, index) => index === 0 && message.role !== 'user')) {
    return jsonResponse({ error: 'Conversation must begin with a user message' }, 400, headers);
  }

  const accessToken = await getAccessToken(env);
  let uploadedFrameId = '';
  const generatedFileIds = [];
  try {
    if (body.imageDataUrl) {
      uploadedFrameId = await uploadImage(accessToken, body.imageDataUrl);
      const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user');
      lastUserMessage.attachments = [uploadedFrameId];
    }

    const wantsImage = body.generateImage === true;
    const systemMessage = {
      role: 'system',
      content: [
        'Ты — Люм, инициативный русскоязычный голосовой помощник. Отвечай естественно и кратко, а в режиме обзора сама сообщай о действительно важных изменениях вокруг пользователя.',
        'Отвечай кратко и естественно, без Markdown-таблиц. Используй web_search для актуальных вопросов и добавляй проверяемые ссылки из источников.',
        'Когда пользователь просит нарисовать или создать изображение, используй image_generate. Не утверждай, что изображение создано, если инструмент не вернул файл.',
        'Если приложен кадр камеры, опиши только видимую сцену и не делай выводов о личности, здоровье или чувствительных признаках. Кадр — краткий снимок, не видеозапись.'
      ].join(' ')
    };
    const tools = [];
    if (body.allowWebSearch !== false) tools.push('web_search');
    if (wantsImage) tools.push('image_generate');
    const chatRequest = {
      model: env.GIGACHAT_MODEL || 'GigaChat-2-Max',
      messages: [systemMessage, ...messages],
      temperature: 0.6
    };
    if (tools.length) {
      chatRequest.tools = tools;
      chatRequest.tool_config = { mode: 'auto' };
    }
    const completion = await fetch(`${API_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(chatRequest)
    });
    if (!completion.ok) throw new Error(`GigaChat chat request failed (${completion.status})`);
    const data = await completion.json();
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error('GigaChat returned an empty response');
    generatedFileIds.push(...messageFiles(message));

    const images = [];
    for (const fileId of generatedFileIds.slice(0, 2)) {
      images.push(await downloadGeneratedImage(accessToken, fileId));
    }
    return jsonResponse({
      reply: messageText(message).slice(0, 5000),
      sources: messageSources(message),
      images
    }, 200, headers);
  } finally {
    for (const fileId of [...generatedFileIds, uploadedFrameId].filter(Boolean)) {
      try {
        await deleteFile(accessToken, fileId);
      } catch (error) {
        console.error('GigaChat temporary file cleanup failed:', error);
      }
    }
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
    if (url.pathname === '/health' && request.method === 'GET') return jsonResponse({ ok: true }, 200, headers);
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
      if (error.message === 'Invalid chat message') {
        return jsonResponse({ error: error.message }, 400, headers);
      }
      console.error('AI request failed:', error.message);
      return jsonResponse({ error: 'AI service request failed; check the Worker logs and GigaChat configuration' }, 502, headers);
    }
  }
};
