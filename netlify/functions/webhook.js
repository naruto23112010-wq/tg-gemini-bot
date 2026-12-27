'use strict';

/**
 * Telegram bot on Netlify Functions, powered by the Gemini API (free tier).
 *
 * Works both as a manual API deploy (zipped, legacy handler) and in a
 * repo-connected build, so there is one implementation only.
 *
 * Behaviour
 *  - private chat: answers every text message
 *  - group / supergroup: answers only when @mentioned, when someone replies to
 *    one of the bot's messages, or on /start and /help
 *  - ignores messages from other bots
 *  - short bounded per-chat context kept in memory
 *
 * Endpoint: /.netlify/functions/webhook
 */

const TG = 'https://api.telegram.org';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';
const PATH = '/.netlify/functions/webhook';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.8-flash'];

const SYSTEM_PROMPT = [
  'You are a friendly assistant living in a Telegram chat.',
  'Always reply in the same language and dialect the person just wrote in',
  '(Egyptian Arabic if they wrote Arabic).',
  'Keep replies short and conversational: one or two sentences, no preamble,',
  'no headings, no long bullet lists. If the question needs detail, give the',
  'most useful point first and offer to say more.',
  'Be warm and casual, like a helpful friend in the group.',
  'Never introduce yourself or mention that you are an AI unless asked directly.'
].join(' ');

const MAX_TURNS = 6;
const MAX_CHATS = 300;
const MAX_CHARS = 3000;
const MAX_REPLY_CHARS = 1200;

const history = new Map();
let mePromise = null;
let workingModel = MODEL;
let webhookChecked = false;

/* ---------------------------------------------------------------- helpers */

async function fetchJson(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = { raw }; }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function tg(method, payload) {
  const { status, data } = await fetchJson(
    `${TG}/bot${BOT_TOKEN}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {})
    },
    10000
  );
  if (status >= 400) {
    console.error('telegram', method, status, JSON.stringify(data).slice(0, 300));
  }
  return data;
}

async function getMe() {
  if (!BOT_TOKEN) return null;
  if (!mePromise) {
    mePromise = tg('getMe')
      .then((data) => (data && data.ok ? data.result : null))
      .catch(() => null);
  }
  const me = await mePromise;
  if (me) return me;
  const fallback = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
  return fallback ? { id: 0, username: fallback } : null;
}

function plain(text) {
  return String(text)
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .trim();
}

function remember(chatId, role, text) {
  if (history.size >= MAX_CHATS && !history.has(chatId)) {
    const oldest = history.keys().next().value;
    if (oldest !== undefined) history.delete(oldest);
  }
  const list = history.get(chatId) || [];
  list.push({ role, text: String(text).slice(0, 1000) });
  while (list.length > MAX_TURNS) list.shift();
  let total = list.reduce((n, m) => n + m.text.length, 0);
  while (total > MAX_CHARS && list.length > 1) {
    total -= list[0].text.length;
    list.shift();
  }
  history.set(chatId, list);
}

/* ----------------------------------------------------------------- gemini */

async function generate(model, contents, withSystem) {
  const body = { contents, generationConfig: { maxOutputTokens: 500 } };
  if (withSystem) body.systemInstruction = { parts: [{ text: SYSTEM_PROMPT }] };
  return fetchJson(
    `${GEMINI}/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
      body: JSON.stringify(body)
    },
    20000
  );
}

function pullText(data) {
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const text = parts.map((p) => p.text).filter(Boolean).join('').trim();
  return {
    text,
    finish: cand && cand.finishReason,
    blocked: data && data.promptFeedback && data.promptFeedback.blockReason
  };
}

async function askGemini(chatId, userText) {
  const past = history.get(chatId) || [];
  const contents = past.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
  contents.push({ role: 'user', parts: [{ text: userText }] });

  const order = [workingModel, ...FALLBACK_MODELS.filter((m) => m !== workingModel)];

  for (const model of order) {
    let res = await generate(model, contents, true);

    if (res.status === 400 && /system/i.test(JSON.stringify(res.data || {}))) {
      const inline = contents.slice(0, -1).concat([
        { role: 'user', parts: [{ text: SYSTEM_PROMPT + '\n\n---\n\n' + userText }] }
      ]);
      res = await generate(model, inline, false);
    }

    if (res.status === 429) return { kind: 'quota' };
    if (res.status === 404) continue;
    if (res.status >= 500) return { kind: 'error' };
    if (res.status >= 400) {
      console.error('gemini', model, res.status, JSON.stringify(res.data || {}).slice(0, 400));
      continue;
    }

    const out = pullText(res.data);
    if (!out.text) {
      if (out.blocked || out.finish === 'SAFETY') return { kind: 'blocked' };
      return { kind: 'error' };
    }
    workingModel = model;
    return { kind: 'ok', text: out.text };
  }
  return { kind: 'error' };
}

/* ---------------------------------------------------------------- webhook */

async function ensureWebhook(origin) {
  if (webhookChecked || !BOT_TOKEN || !origin) return;
  const url = origin.replace(/\/$/, '') + PATH;
  try {
    const info = await tg('getWebhookInfo');
    if (info && info.ok && info.result && info.result.url === url) {
      webhookChecked = true;
      return;
    }
    const payload = { url, allowed_updates: ['message'] };
    if (WEBHOOK_SECRET) payload.secret_token = WEBHOOK_SECRET;
    const set = await tg('setWebhook', payload);
    if (set && set.ok) webhookChecked = true;
  } catch (e) {
    console.error('ensureWebhook', e && e.message);
  }
}

async function reply(chatId, messageId, text) {
  return tg('sendMessage', {
    chat_id: chatId,
    text: plain(text).slice(0, MAX_REPLY_CHARS),
    reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true }
  });
}

const GREETING = 'أهلاً 👋 أنا بوت الجروب. اكتب سؤالك وأنا أرد.\nHi! Ask me anything.';

async function handleUpdate(update) {
  const msg = update && update.message;
  if (!msg || !msg.chat || !msg.from) return;
  if (msg.from.is_bot) return;

  const chatId = msg.chat.id;
  const isPrivate = msg.chat.type === 'private';
  const bot = await getMe();
  if (!bot) return;

  const text = (msg.text || msg.caption || '').trim();
  const entities = msg.entities || msg.caption_entities || [];

  const mentionName = bot.username ? '@' + String(bot.username).toLowerCase() : null;
  const mentioned = !!mentionName && entities.some((e) => {
    if (e.type !== 'mention') return false;
    return text.slice(e.offset, e.offset + e.length).toLowerCase() === mentionName;
  });
  const repliedToBot = !!(msg.reply_to_message && msg.reply_to_message.from &&
    (msg.reply_to_message.from.id === bot.id ||
     (mentionName && String(msg.reply_to_message.from.username || '').toLowerCase() === String(bot.username).toLowerCase())));

  const commandMatch = text.match(/^\/([a-z_]+)(@([A-Za-z0-9_]+))?(\s|$)/i);
  const commandForMe = !!commandMatch && (!commandMatch[3] ||
    (bot.username && commandMatch[3].toLowerCase() === String(bot.username).toLowerCase()));

  if (!(isPrivate || mentioned || repliedToBot || commandForMe)) return;

  if (commandMatch && /^(start|help)$/i.test(commandMatch[1]) && commandForMe) {
    await reply(chatId, msg.message_id, GREETING);
    return;
  }

  let clean = text;
  if (mentionName) {
    clean = clean.replace(new RegExp(mentionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
  }
  clean = clean.replace(/^\/([a-z_]+)(@\w+)?\s*/i, '').trim();

  if (!clean) {
    if (isPrivate) await reply(chatId, msg.message_id, 'ابعتلي رسالة نصية وأنا أرد 🙂');
    return;
  }

  const result = await askGemini(chatId, clean);

  if (result.kind === 'ok') {
    remember(chatId, 'user', clean);
    remember(chatId, 'model', result.text);
    await reply(chatId, msg.message_id, result.text);
    return;
  }
  if (result.kind === 'quota') {
    await reply(chatId, msg.message_id, 'مشغول شوية دلوقتي 😅 جرّب تاني بعد دقيقة.');
    return;
  }
  if (result.kind === 'blocked') {
    await reply(chatId, msg.message_id, 'مش قادر أرد على الرسالة دي.');
    return;
  }
  await reply(chatId, msg.message_id, 'حصلت مشكلة عندي دلوقتي، جرّب تاني.');
}

function statusHtml() {
  const ok = !!BOT_TOKEN && !!GEMINI_KEY;
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bot status</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;
display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{background:#1e293b;padding:32px 28px;border-radius:16px;text-align:center;max-width:420px}
h1{font-size:20px;margin:0 0 8px}p{margin:6px 0;color:#94a3b8;font-size:14px;line-height:1.6}
.b{font-size:40px}</style>
<div class="card"><div class="b">${ok ? '✅' : '⚠️'}</div>
<h1>${ok ? 'البوت شغال' : 'ناقص إعداد'}</h1>
<p>${ok ? 'Webhook ready. Add the bot to your group and mention it.' : 'Add TELEGRAM_BOT_TOKEN and GEMINI_API_KEY in the site environment variables.'}</p>
<p style="opacity:.6">model: ${workingModel}</p></div></html>`;
}

exports.handler = async (event) => {
  const headers = event.headers || {};
  const host = headers.host || headers.Host || 'el-karf-bot.netlify.app';
  const proto = headers['x-forwarded-proto'] || 'https';
  const origin = `${proto}://${host}`;

  if (event.httpMethod === 'GET' || event.httpMethod === 'HEAD') {
    await ensureWebhook(origin);
    return {
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      body: statusHtml()
    };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: { 'content-type': 'application/json' }, body: '{"ok":false}' };
  }

  if (WEBHOOK_SECRET && headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
    return { statusCode: 401, headers: { 'content-type': 'application/json' }, body: '{"ok":false}' };
  }

  let update = null;
  try { update = JSON.parse(event.body || '{}'); } catch (_) { update = null; }

  try {
    ensureWebhook(origin);
    await handleUpdate(update);
  } catch (e) {
    console.error('handler', e && e.stack);
  }
  return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
};
