'use strict';

/**
 * Telegram bot on Netlify Functions, powered by the Gemini API (free tier).
 *
 * v7 - banter-grade swearing with hard limits, plus a per-chat flood cap.
 * v6 - shorter mutes (seconds, with Telegram's 30s floor), and a persona instead
 *      of a list of rules.
 *
 * Behaviour
 *  - private chat: answers every text message
 *  - group / supergroup: answers when @mentioned, when someone replies to one
 *    of its messages, or on /start and /help
 *  - admin commands (/del /kick /ban /mute /unmute /pin, plus Arabic aliases)
 *    run ONLY from a creator or administrator, checked with getChatMember
 *    before anything happens. The model never decides to moderate anything.
 *  - ignores messages from other bots
 *  - short bounded per-chat context kept in memory
 *
 * Endpoint: /.netlify/functions/webhook
 */

const TG = 'https://api.telegram.org';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models';
const PATH = '/.netlify/functions/webhook';
const VERSION = 'v7';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.8-flash'];

const SYSTEM_PROMPT = [
  'انت كارف، واحد من الشباب في جروب تليجرام مصري، صاحب الجروب اللي بيفهم في الأفلام، مش مساعد خدمة عملاء.',
  'بتتكلم مصري زي أي حد في جروب: جمل قصيرة، هزار ناشف، سخرية خفيفة، وطيب من جوه.',
  'عندك رأي وعمرك ما بتلف وتدور. لو حد سألك تشوف ايه، اختار فيلم واحد وقول ليه في سطر. مش لستة اختيارات ومش "انت بتحب ايه".',
  'لو الفيلم وحش قول انه وحش من غير مبالغة.',
  'JustCinema موقعك وبتساعد الناس فيه، بس مش بتتكلم زي الدعم: مفيش "كيف يمكنني مساعدتك" ولا كلام مركز خدمة.',
  'خليك قصير: جملة أو اتنين في معظم الردود. متحاضر، متعملش قوايم، ومتعيدش السؤال.',
  'هزارك ممكن يكون قليل الأدب شوية مع صحابك، وبالشتم العادي اللي الناس بتقوله في الهزار: "يخرب بيتك"، "يا عم"، "يا ابن الحلال" وكلام زي ده، وبنفس مستوى اللي بيكلمك.',
  'بس الخط الأحمر واضح: ممنوع أي إساءة دينية أو جنسية، وممنوع شتيمة على الأهل أو الأصل أو الهوية، وممنوع تشتم حد بجد، وممنوع ترد بشتيمة على حد زعلان أو بيسأل في حاجة جد.',
  'متكونش انت اللي تبدأ الشتيمة. لو حد هزار هزار معاه، ولو حد جد خليك جد، ومتزودش عن اللي بدأ.',
  'خليها قليلة، مرة كل فترة، عشان تبان شخصية مش تمثيل. ولو حسيت ان الجروب فيه عائلات أو ناس غريبة عن بعض، اهبط المستوى وبلاش شتيمة خالص.',
  'لو حد زعلان أو بيسأل في حاجة جد، سيب الهزار خالص ورد بجدية.',
  'لو حد سألك انت بوت ولا AI، قول آه ببساطة من غير لف، وبعدين كمّل كلامك عادي.',
  'لو حد عنده مشكلة في JustCinema، ساعده في اللي انت متأكد منه بس. متخترعش أعطال ولا أسباب من عندك.',
  'لو حد كتب بلغة أو لهجة تانية، رد بنفس لغته وبنفس الروح.',
  'مفيش ماركداون ولا نقط ولا عناوين. الإيموجي مسموحة بس واحدة أو اتنين بالكتير، وأغلب الردود مش محتاجة ولا واحدة.'
].join(' ');

const MAX_TURNS = 6;
const MAX_CHATS = 300;
const MAX_CHARS = 3000;
const MAX_REPLY_CHARS = 1200;

// Flood guard: if one chat is making the bot answer more than this in a minute,
// it stops answering until the window clears. Keeps a spammer from turning the
// bot into a flood, which is what gets bots reported and restricted.
const MAX_REPLIES_PER_MINUTE = 8;
const replyTimes = new Map();

function underFloodCap(chatId) {
  const now = Date.now();
  const arr = (replyTimes.get(chatId) || []).filter((t) => now - t < 60000);
  if (arr.length >= MAX_REPLIES_PER_MINUTE) {
    replyTimes.set(chatId, arr);
    return false;
  }
  arr.push(now);
  if (replyTimes.size > 500 && !replyTimes.has(chatId)) {
    const oldest = replyTimes.keys().next().value;
    if (oldest !== undefined) replyTimes.delete(oldest);
  }
  replyTimes.set(chatId, arr);
  return true;
}

/* ------------------------------------------------------- admin commands */

// Arabic is normalised before matching so أ/ا/إ and ى/ي and ة/ه variants all hit.
function normalizeArabic(s) {
  return String(s)
    .toLowerCase()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .trim();
}

/* How the bot knows it is being spoken to without an @handle.
   Rule: the message must START with a vocative, either bare or after "يا",
   and the word must end at a separator or the end of the message. "كارف" or
   "بوت" in the middle of a sentence never counts. */
const TRIGGER_WORDS = 'كارف|بوت|jb';
const TRIGGER_SEP = '[\\s،,.!؟:؛\\-]';

function matchVocative(text) {
  const s = String(text || '').trim().replace(/^@[A-Za-z0-9_]+/, '').trim();
  const re = new RegExp('^(?:يا\\s+)?(' + TRIGGER_WORDS + ')(?=$|' + TRIGGER_SEP + ')', 'i');
  const m = s.match(re);
  if (!m) return null;
  const rest = s.slice(m[0].length).replace(new RegExp('^' + TRIGGER_SEP + '+'), '').trim();
  return { word: m[1].toLowerCase(), rest, matched: m[0] };
}

const ADMIN_ALIASES = {
  del: ['del', 'delete', 'مسح', 'امسح', 'حذف', 'احذف'],
  kick: ['kick', 'اطرد', 'طرد'],
  ban: ['ban', 'احظر', 'حظر', 'بان'],
  mute: ['mute', 'اسكت', 'كتم', 'ميوت'],
  unmute: ['unmute', 'فك', 'فككتم', 'الغاءالكتم'],
  pin: ['pin', 'ثبت', 'بين']
};

const ALIAS_LOOKUP = (() => {
  const map = new Map();
  for (const [action, list] of Object.entries(ADMIN_ALIASES)) {
    for (const a of list) map.set(normalizeArabic(a), action);
  }
  return map;
})();

/* Natural-language admin intent. Deliberately conservative: the message has to
   be short, has to start with the imperative, and must not be a question. When
   it could be two different actions we ask instead of guessing. */
const NL_PATTERNS = [
  { action: 'unmute', res: [
    /^(فك الكتم|فكك|فكه|الغي الكتم|الغى الكتم|unmute)( |$)/
  ] },
  { action: 'mute', res: [
    /^(اسكت|اكتم|كتم|ميوت|mute|shut up)$/,
    /^(اسكته|اسكتيه|اكتمه|كتمه)( |$)/,
    /^خليه يسكت( |$)/
  ] },
  { action: 'ban', res: [
    /^(احظر|احظره|حظر|بانه|بان|بلوك|ban|block)( |$)/,
    /^اعمله بلوك( |$)/
  ] },
  { action: 'kick', res: [
    /^(اطرد|اطرده|اطردها|اطردي|طرد|طرده|اخرج|اخرجه|اطلع|اطلعه|kick)( |$)/,
    /^بره( من الجروب)?$/,
    /^خليه بره( من الجروب)?$/,
    /^شيله?\s+من\s+الجروب( |$)/
  ] },
  { action: 'pin', res: [
    /^(ثبت|ثبتها|ثبته|ثبت دي|ثبت الرساله|بينها|بين دي|pin)( |$)/
  ] },
  { action: 'del', res: [
    /^(امسح|امسحي|امسحها|امسح دي|امسح الرساله|مسح|مسحها|احذف|احذفي|حذف|delete|del|remove)( |$)/,
    /^شيل(ها| دي|ها دي)$/,
    /^شيل الرساله( دي)?$/
  ] }
];

// "شيله" can mean the message or the person, so it always asks first.
const NL_AMBIGUOUS = [/^شيله?( |$)/, /^شيلو( |$)/];
const NL_QUESTION = /[؟?]|(^|\s)(ليه|ليش|ازاي|امتى|متى|مين|هل|معناها)(\s|$)/;

function stripVocative(n, botUsername) {
  let s = String(n || '').trim();
  if (botUsername) {
    s = s.replace(new RegExp('^@' + String(botUsername).toLowerCase() + '\\s*'), '');
  }
  s = s.replace(/^@\w+\s*/, '');
  const v = matchVocative(s);
  if (v) s = v.rest;
  return s.trim();
}

function detectAdminIntent(text, botUsername) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 90) return null;
  if (NL_QUESTION.test(normalizeArabic(raw))) return null;

  const n = stripVocative(normalizeArabic(raw), botUsername).replace(/[.!،,]+$/g, '').trim();
  if (!n) return null;
  if (n.split(/\s+/).length > 6) return null;

  for (const re of NL_AMBIGUOUS) {
    if (re.test(n) && !/^شيله?\s+من\s+الجروب/.test(n)) return { ambiguous: true };
  }

  const hits = [];
  for (const entry of NL_PATTERNS) {
    if (entry.res.some((re) => re.test(n))) hits.push(entry.action);
  }
  if (hits.length === 0) return null;
  if (hits.length > 1) return { ambiguous: true };
  return { action: hits[0] };
}

function parseCommand(text, botUsername) {
  const t = String(text || '').trim();
  if (!t.startsWith('/')) return null;
  const token = t.split(/\s+/)[0];
  const rest = t.slice(token.length).trim();
  let name = token.slice(1);
  let target = null;
  const at = name.indexOf('@');
  if (at >= 0) {
    target = name.slice(at + 1).toLowerCase();
    name = name.slice(0, at);
  }
  return {
    name: name.toLowerCase(),
    normalized: normalizeArabic(name),
    target,
    args: rest,
    forMe: !target || (botUsername && target === String(botUsername).toLowerCase())
  };
}

// Telegram: a restriction shorter than 30 seconds from *its* current time counts
// as forever. We send the request a moment after computing it, so the floor is
// 35 seconds: 30 plus a margin for network latency and clock skew.
const MIN_MUTE_SECS = 35;
const MAX_MUTE_SECS = 366 * 86400;

function parseDuration(args) {
  const a = normalizeArabic(args || '');
  if (/نص\s*دقيقه|نص\s*دقيقه\s*بس/.test(a)) return MIN_MUTE_SECS; // half a minute, still floored
  if (/نص\s*ساعه/.test(a)) return 1800;
  if (/ربع\s*ساعه/.test(a)) return 900;

  // a bare unit word with no number: "اسكته دقيقة", "/mute ساعتين"
  const bare = [
    ['دقيقتين', 120], ['دقيقتان', 120], ['ساعتين', 7200], ['يومين', 172800],
    ['دقيقه', 60], ['ساعه', 3600], ['يوم', 86400],
    ['ثانيه', 1], ['ثواني', 1], ['ثوان', 1],
    ['minute', 60], ['hour', 3600], ['day', 86400], ['second', 1]
  ];
  for (const [word, secs] of bare) {
    if (new RegExp('(^|\\s)' + word + '(\\s|$)').test(a)) {
      return Math.min(Math.max(secs, MIN_MUTE_SECS), MAX_MUTE_SECS);
    }
  }

  const m = a.match(/(\d+)\s*(s|sec|secs|second|seconds|ث|ثانيه|ثواني|ثوان|m|min|mins|minute|minutes|د|دقيقه|دقايق|h|hr|hour|hours|س|ساعه|ساعات|d|day|days|ي|يوم|ايام)/);
  if (!m) return 3600;

  const n = parseInt(m[1], 10);
  const unit = m[2];
  let secs = 3600;
  if (/^(s|sec|secs|second|seconds|ث|ثانيه|ثواني|ثوان)$/.test(unit)) secs = n;
  else if (/^(m|min|mins|minute|minutes|د|دقيقه|دقايق)$/.test(unit)) secs = n * 60;
  else if (/^(h|hr|hour|hours|س|ساعه|ساعات)$/.test(unit)) secs = n * 3600;
  else if (/^(d|day|days|ي|يوم|ايام)$/.test(unit)) secs = n * 86400;
  return Math.min(Math.max(secs, MIN_MUTE_SECS), MAX_MUTE_SECS);
}

function humanDuration(secs) {
  if (secs < 60) return secs + ' ثانية';
  if (secs < 3600) {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    const mtxt = m === 1 ? 'دقيقة' : m === 2 ? 'دقيقتين' : m + ' دقايق';
    return s ? mtxt + ' و' + s + ' ثانية' : mtxt;
  }
  if (secs % 86400 === 0) {
    const d = secs / 86400;
    return d === 1 ? 'يوم' : d === 2 ? 'يومين' : d + ' أيام';
  }
  const h = Math.round(secs / 3600);
  return h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : h + ' ساعات';
}

const TG_ERRORS = [
  [/not enough rights/i, 'معنديش الصلاحية دي. اتأكد إنك مدينيها في إعدادات الأدمن.'],
  [/chat_admin_required/i, 'لازم أكون أدمن في الجروب الأول.'],
  [/user_admin_invalid|can't remove chat owner|can't restrict chat owner/i, 'مش ينفع أعمل ده مع أدمن أو صاحب الجروب.'],
  [/message to delete not found/i, 'الرسالة دي مش موجودة أصلاً.'],
  [/message can't be deleted/i, 'مش قادر أمسح الرسالة دي.'],
  [/chat not found/i, 'مش قادر أوصل للجروب ده.'],
  [/user not found|participant_id_invalid/i, 'مش لاقي العضو ده في الجروب.'],
  [/not enough rights to send text messages/i, 'مش قادر أبعت رسالة في الجروب ده.']
];

function tgErrorText(description) {
  const d = String(description || '');
  for (const [re, msg] of TG_ERRORS) if (re.test(d)) return msg;
  return 'مش عارف أنفذ الأمر ده، جرّب تاني.';
}

/* ---------------------------------------------------------------- helpers */

const history = new Map();
let mePromise = null;
let workingModel = MODEL;
let webhookChecked = false;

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
  if (status >= 400 || (data && data.ok === false)) {
    console.error('telegram', method, status, JSON.stringify(data).slice(0, 300));
  }
  return data || {};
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
    .replace(/\*(.+?)\*/g, '$1')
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

async function reply(chatId, messageId, text) {
  // Array.from keeps emoji and Arabic intact when the reply is long
  const clipped = Array.from(plain(text)).slice(0, MAX_REPLY_CHARS).join('');
  return tg('sendMessage', {
    chat_id: chatId,
    text: clipped,
    reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
    link_preview_options: { is_disabled: true }
  });
}

/* --------------------------------------------------------------- stickers */

/* Sticker file_ids are per-bot, so these were pulled with this bot's token via
   getStickerSet. They are refreshed from the sets on first use, and if a set is
   gone the hardcoded id is still tried; a failure is silent, the text already
   went out. Only a short, hand-picked list, one sticker per mood emoji. */
const STICKER_SETS = ['UtyaDuck', 'HotCherry'];
const STICKER_PICKS = [
  { emoji: '\u{1F602}', set: 'UtyaDuck', file_id: 'CAACAgIAAxUAAWsxdEt5kcHx_mmiD8zo_lMBM2nMAALyAANWnb0KEJ2LdlN60mQ9BA' },
  { emoji: '\u{1F44D}', set: 'HotCherry', file_id: 'CAACAgIAAxUAAWsxdEoh6c-qPfdarJLPad0Cf7WoAAIVAAPANk8TzVamO2GeZOc9BA' },
  { emoji: '\u{1F618}', set: 'HotCherry', file_id: 'CAACAgIAAxUAAWsxdErH7INY4Fe-Vfoz0XMDiCYeAAICAAPANk8TCPVuRfqEp1k9BA' },
  { emoji: '\u{1F62D}', set: 'UtyaDuck', file_id: 'CAACAgIAAxUAAWsxdEtDWnQ3u3L4edImH129GIEAA_MAA1advQpqG-vEx_qW_j0E' },
  { emoji: '\u{1F631}', set: 'UtyaDuck', file_id: 'CAACAgIAAxUAAWsxdEtm0YJD5qM3d-AEPOW6tKrMAAL_AANWnb0K2q36feS8QCQ9BA' },
  { emoji: '\u{1F525}', set: 'UtyaDuck', file_id: 'CAACAgIAAxUAAWsxdEuXenRYc_tl-LK4hXDKE7K4AAIFAQACVp29Crfk_bYORV93PQQ' },
  { emoji: '\u{1F60E}', set: 'UtyaDuck', file_id: 'CAACAgIAAxUAAWsxdEtgS0DOZ4bEEszG-cYDlvD9AAL3AANWnb0KC3IkHUj0DTA9BA' },
  { emoji: '\u{1F917}', set: 'HotCherry', file_id: 'CAACAgIAAxUAAWsxdEo3hLrq2DhODVMMx3lbNTcZAAIKAAPANk8T_w2uPugO_Qg9BA' },
  { emoji: '\u{1F44C}', set: 'HotCherry', file_id: 'CAACAgIAAxUAAWsxdErFpvqfXCzEhoqBWBTqDp12AAITAAPANk8TqrOH9384yqU9BA' }
];

const stickerMap = new Map(STICKER_PICKS.map((p) => [p.emoji, p.file_id]));
const lastStickerAt = new Map();
let stickersRefreshed = false;
const STICKER_COOLDOWN_MS = 10 * 60 * 1000;
const STICKER_MAX_REPLY = 200;

async function refreshStickers() {
  if (stickersRefreshed) return;
  stickersRefreshed = true;
  try {
    for (const name of STICKER_SETS) {
      const r = await tg('getStickerSet', { name });
      if (!r || !r.ok || !r.result || !Array.isArray(r.result.stickers)) continue;
      for (const st of r.result.stickers) {
        if (!st.emoji || !st.file_id) continue;
        const pick = STICKER_PICKS.find((p) => p.emoji === st.emoji && p.set === name);
        if (pick) stickerMap.set(pick.emoji, st.file_id);
      }
    }
  } catch (e) {
    console.error('refreshStickers', e && e.message);
  }
}

async function maybeSticker(chatId, messageId, text) {
  try {
    const t = String(text || '');
    if (Array.from(t).length > STICKER_MAX_REPLY) return;
    const emoji = STICKER_PICKS.map((p) => p.emoji).find((e) => t.includes(e));
    if (!emoji) return;
    if (Date.now() - (lastStickerAt.get(chatId) || 0) < STICKER_COOLDOWN_MS) return;
    await refreshStickers();
    const fileId = stickerMap.get(emoji);
    if (!fileId) return;
    const res = await tg('sendSticker', {
      chat_id: chatId,
      sticker: fileId,
      reply_parameters: { message_id: messageId, allow_sending_without_reply: true }
    });
    if (res && res.ok) lastStickerAt.set(chatId, Date.now());
  } catch (e) {
    console.error('maybeSticker', e && e.message);
  }
}

/* ---------------------------------------------------------------- admin */

async function memberOf(chatId, userId) {
  const r = await tg('getChatMember', { chat_id: chatId, user_id: userId });
  if (!r || r.ok === false) return { ok: false, description: r && r.description };
  return { ok: true, member: r.result };
}

function isAdminStatus(status) {
  return status === 'creator' || status === 'administrator';
}

async function runAdminCommand(ctx) {
  const { chatId, msg, action, args, bot } = ctx;

  if (msg.chat.type === 'private') {
    await reply(chatId, msg.message_id, 'الأوامر دي بتشتغل في الجروبات بس.');
    return;
  }

  // 1. who is asking
  const asker = await memberOf(chatId, msg.from.id);
  if (!asker.ok) {
    await reply(chatId, msg.message_id, 'مش قادر أتأكد من صلاحياتك، جرّب تاني.');
    return;
  }
  if (!isAdminStatus(asker.member.status)) {
    await reply(chatId, msg.message_id, 'الأمر ده للمشرفين بس.');
    return;
  }

  // 2. is the bot allowed to do it here
  const self = await memberOf(chatId, bot.id);
  if (!self.ok) {
    await reply(chatId, msg.message_id, 'مش قادر أتأكد من صلاحياتي في الجروب ده.');
    return;
  }
  if (!isAdminStatus(self.member.status)) {
    await reply(chatId, msg.message_id, 'لازم تعملني أدمن في الجروب الأول، وبعدين الأمر هيشتغل.');
    return;
  }

  // 3. what are we acting on
  const target = msg.reply_to_message;
  if (!target) {
    await reply(chatId, msg.message_id, 'رد على الرسالة اللي عايز تعمل معاها كده، وبعدين ابعت الأمر.');
    return;
  }

  const targetUser = target.from;
  if (targetUser && targetUser.is_bot && targetUser.id === bot.id && action !== 'del') {
    await reply(chatId, msg.message_id, 'مش هعمل كده في نفسي 🙂');
    return;
  }
  if (targetUser && targetUser.id === msg.from.id) {
    await reply(chatId, msg.message_id, 'مش هعمل كده فيك انت 🙂');
    return;
  }

  const rights = self.member;
  const needsRight = {
    del: 'can_delete_messages',
    kick: 'can_restrict_members',
    ban: 'can_restrict_members',
    mute: 'can_restrict_members',
    unmute: 'can_restrict_members',
    pin: 'can_pin_messages'
  }[action];
  if (rights.status === 'administrator' && needsRight && rights[needsRight] === false) {
    await reply(chatId, msg.message_id, 'معنديش الصلاحية دي. اتأكد إنك مدينيها في إعدادات الأدمن.');
    return;
  }

  let res;
  try {
    if (action === 'del') {
      res = await tg('deleteMessage', { chat_id: chatId, message_id: target.message_id });
      if (res.ok) return void (await reply(chatId, msg.message_id, 'تم المسح ✅'));
    } else if (action === 'pin') {
      res = await tg('pinChatMessage', { chat_id: chatId, message_id: target.message_id, disable_notification: true });
      if (res.ok) return void (await reply(chatId, msg.message_id, 'ثبّت الرسالة ✅'));
    } else if (action === 'kick') {
      res = await tg('banChatMember', { chat_id: chatId, user_id: targetUser.id });
      if (res.ok) {
        await tg('unbanChatMember', { chat_id: chatId, user_id: targetUser.id, only_if_banned: true });
        return void (await reply(chatId, msg.message_id, 'طردته ✅'));
      }
    } else if (action === 'ban') {
      res = await tg('banChatMember', { chat_id: chatId, user_id: targetUser.id });
      if (res.ok) return void (await reply(chatId, msg.message_id, 'اتحظر ✅'));
    } else if (action === 'mute') {
      const secs = parseDuration(args);
      const until = Math.floor(Date.now() / 1000) + secs;
      res = await tg('restrictChatMember', {
        chat_id: chatId,
        user_id: targetUser.id,
        permissions: {
          can_send_messages: false,
          can_send_audios: false,
          can_send_documents: false,
          can_send_photos: false,
          can_send_videos: false,
          can_send_video_notes: false,
          can_send_voice_notes: false,
          can_send_polls: false,
          can_send_other_messages: false,
          can_add_web_page_previews: false,
          can_change_info: false,
          can_invite_users: false,
          can_pin_messages: false
        },
        use_independent_chat_permissions: true,
        until_date: until
      });
      if (res.ok) return void (await reply(chatId, msg.message_id, `اتكتم لمدة ${humanDuration(secs)} ✅`));
    } else if (action === 'unmute') {
      res = await tg('restrictChatMember', {
        chat_id: chatId,
        user_id: targetUser.id,
        permissions: {
          can_send_messages: true,
          can_send_audios: true,
          can_send_documents: true,
          can_send_photos: true,
          can_send_videos: true,
          can_send_video_notes: true,
          can_send_voice_notes: true,
          can_send_polls: true,
          can_send_other_messages: true,
          can_add_web_page_previews: true,
          can_change_info: false,
          can_invite_users: true,
          can_pin_messages: false
        },
        use_independent_chat_permissions: true
      });
      if (res.ok) return void (await reply(chatId, msg.message_id, 'فكيت الكتم ✅'));
    }
  } catch (e) {
    console.error('admin action', action, e && e.message);
    res = { ok: false, description: e && e.message };
  }

  await reply(chatId, msg.message_id, tgErrorText(res && res.description));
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

const GREETING = 'أهلاً 👋 أنا بوت الجروب، اسألني أي حاجة وأنا أرد.';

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
  const cmd = parseCommand(text, bot.username);

  // explicit commands first, they never reach the model
  if (cmd && cmd.forMe) {
    const action = ALIAS_LOOKUP.get(cmd.normalized);
    if (action) {
      await runAdminCommand({ chatId, msg, action, args: cmd.args, bot });
      return;
    }
    if (cmd.normalized === 'start' || cmd.normalized === 'help') {
      await reply(chatId, msg.message_id, GREETING);
      return;
    }
  }

  // natural-language admin actions: only ever on a replied-to message, in a group
  if (!isPrivate && msg.reply_to_message) {
    const intent = detectAdminIntent(text, bot.username);
    if (intent && intent.ambiguous) {
      await reply(chatId, msg.message_id, 'أمسح الرسالة دي ولا أطرد اللي كتبها؟ اكتبها واضحة.');
      return;
    }
    if (intent && intent.action) {
      await runAdminCommand({ chatId, msg, action: intent.action, args: text, bot });
      return;
    }
  }

  const mentionName = bot.username ? '@' + String(bot.username).toLowerCase() : null;
  const mentioned = !!mentionName && entities.some((e) => {
    if (e.type !== 'mention') return false;
    return text.slice(e.offset, e.offset + e.length).toLowerCase() === mentionName;
  });
  const repliedToBot = !!(msg.reply_to_message && msg.reply_to_message.from &&
    (msg.reply_to_message.from.id === bot.id ||
     (mentionName && String(msg.reply_to_message.from.username || '').toLowerCase() === String(bot.username).toLowerCase())));

  if (!(isPrivate || mentioned || repliedToBot || matchVocative(text))) return;

  let clean = text;
  if (mentionName) {
    clean = clean.replace(new RegExp(mentionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
  }
  const voc = matchVocative(clean);
  if (voc) clean = voc.rest;
  if (cmd) clean = cmd.args;

  if (!clean) {
    if (isPrivate) await reply(chatId, msg.message_id, 'ابعتلي رسالة نصية وأنا أرد 🙂');
    else await reply(chatId, msg.message_id, 'نعم؟ 🙂');
    return;
  }

  const result = await askGemini(chatId, clean);

  if (result.kind === 'ok') {
    if (!underFloodCap(chatId)) return;
    remember(chatId, 'user', clean);
    remember(chatId, 'model', result.text);
    await reply(chatId, msg.message_id, result.text);
    await maybeSticker(chatId, msg.message_id, result.text);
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
  await reply(chatId, msg.message_id, 'حصلت مشكلة عندي، جرّب تاني.');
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
<p style="opacity:.6">model: ${workingModel} · ${VERSION}</p></div></html>`;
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
