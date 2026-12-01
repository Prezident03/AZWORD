/* AzWord · AI API (Vercel serverless funksiya)
   POST /api/ai   Authorization: Bearer <Firebase ID token>
   Body: { task: 'example' | 'translate' | 'gloss' | 'words' | 'chat' | 'tts', ... }
   'tts' javobi JSON emas, audio/wav (Groq Orpheus — tabiiy ingliz talaffuzi).

   Xavfsizlik:
   - Har bir so'rov Firebase ID token bilan tekshiriladi (Google sertifikatlari, RS256).
   - Ixtiyoriy prompt yuborib bo'lmaydi — faqat oldindan belgilangan vazifalar.
   - 'words' (AI so'z generatori) oddiy foydalanuvchi uchun aiGeneratorUses
     hisobidan ishlaydi: server foydalanuvchi tokeni bilan Firestore'dan
     qoldiqni o'qiydi va muvaffaqiyatli javobdan keyin 1 taga kamaytiradi.
   - Har bir foydalanuvchi uchun daqiqalik so'rov cheklovi.

   Vercel → Settings → Environment Variables:
     GROQ_API_KEY            (majburiy)
     FIREBASE_PROJECT_ID     (ixtiyoriy, standart — azword-30a2e)
     AI_MODEL                (ixtiyoriy, standart — llama-3.3-70b-versatile)
     TTS_MODEL               (ixtiyoriy, standart — canopylabs/orpheus-v1-english) */

import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

const OWNER_EMAIL = 'abdurasul1406z@gmail.com';
const PROJECT = process.env.FIREBASE_PROJECT_ID || 'azword-30a2e';
/* Birinchi ishlagan model eslab qolinadi; model o'chirilgan bo'lsa keyingisiga o'tiladi */
const MODELS = [...new Set([process.env.AI_MODEL, 'llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'].filter(Boolean))];
let workingModel = null;
const GROQ_BASE = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const GROQ_URL = GROQ_BASE + '/chat/completions';
const TTS_MODEL = process.env.TTS_MODEL || 'canopylabs/orpheus-v1-english';
const TTS_VOICES = ['troy', 'austin', 'daniel', 'hannah', 'autumn', 'diana'];
const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST ? `http://${process.env.FIRESTORE_EMULATOR_HOST}` : 'https://firestore.googleapis.com';
const FS_BASE = `${FS_HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;

const LIMITS = { example: 30, translate: 30, gloss: 30, words: 6, chat: 20, tts: 90 }; // daqiqasiga
const hits = new Map();

class HttpError extends Error {
  constructor(status, message, code, detail) { super(message); this.status = status; this.code = code; this.detail = detail; }
}

function rateLimit(uid, task) {
  const key = uid + ':' + task;
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < 60000);
  if (arr.length >= (LIMITS[task] || 10)) throw new HttpError(429, "Juda ko'p so'rov. Bir daqiqadan keyin qayta urinib ko'ring.", 'rate-limited');
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) hits.clear();
}

/* Firebase ID tokenni Google'ning ochiq sertifikatlari bilan tekshirish (API kalit kerak emas) */
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certCache = { certs: null, exp: 0 };
async function googleCerts() {
  if (certCache.certs && Date.now() < certCache.exp) return certCache.certs;
  const r = await fetch(CERTS_URL);
  if (!r.ok) throw new HttpError(503, "Autentifikatsiya xizmatiga ulanib bo'lmadi");
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certCache = { certs: await r.json(), exp: Date.now() + (m ? Number(m[1]) : 3600) * 1000 };
  return certCache.certs;
}
const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

async function verifyToken(req) {
  const h = req.headers.authorization || req.headers.Authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) throw new HttpError(401, 'Avval tizimga kiring', 'unauthenticated');
  const bad = () => new HttpError(401, 'Sessiya muddati tugagan. Qayta kiring.', 'unauthenticated');
  const parts = token.split('.');
  if (parts.length !== 3) throw bad();
  let header, payload;
  try { header = b64json(parts[0]); payload = b64json(parts[1]); } catch (e) { throw bad(); }
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== PROJECT || payload.iss !== `https://securetoken.google.com/${PROJECT}`) throw bad();
  if (!payload.sub || typeof payload.exp !== 'number' || payload.exp < now || (payload.iat || 0) > now + 300) throw bad();
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    if (header.alg !== 'RS256') throw bad();
    const cert = (await googleCerts())[header.kid];
    if (!cert) throw bad();
    const ok = crypto.createVerify('RSA-SHA256').update(parts[0] + '.' + parts[1]).verify(cert, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw bad();
  }
  return { uid: payload.sub, email: payload.email || '', emailVerified: !!payload.email_verified, token };
}

/* Firestore REST — foydalanuvchining o'z tokeni bilan (xavfsizlik qoidalari amal qiladi) */
async function fsGet(path, token) {
  const r = await fetch(`${FS_BASE}/${path}`, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) throw new HttpError(502, "Ma'lumotlar bazasiga ulanib bo'lmadi");
  return r.json();
}
const fsNumber = (doc, f) => {
  const v = doc && doc.fields && doc.fields[f];
  if (!v) return 0;
  return Number(v.integerValue ?? v.doubleValue ?? 0);
};

const fsEmails = (doc, f) => {
  const v = doc && doc.fields && doc.fields[f];
  return (v && v.arrayValue && v.arrayValue.values || []).map(x => x.stringValue).filter(Boolean);
};
/* firestore.rules dagi isAdmin() bilan bir xil: email tasdiqlangan bo'lishi shart */
async function isAdmin(user) {
  if (!user.emailVerified || !user.email) return false;
  if (user.email === OWNER_EMAIL) return true;
  try {
    /* settings/admins faqat adminlarga ochiq — oddiy foydalanuvchi uchun 403 → false */
    const a = await fsGet('settings/admins', user.token).catch(() => null);
    if (fsEmails(a, 'emails').includes(user.email)) return true;
    const s = await fsGet('settings/main', user.token);
    return fsEmails(s, 'admins').includes(user.email);
  } catch (e) { return false; }
}

const noCredits = () => new HttpError(402, "AI generator urinishlari tugagan. Do'kondan sotib oling.", 'no-credits');
async function fsPost(path, token, body) {
  return fetch(`${FS_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}
async function consumeGeneratorUse(user) {
  const first = await fsGet(`users/${user.uid}`, user.token);
  if (fsNumber(first, 'aiGeneratorUses') <= 0) throw noCredits();
  return {
    /* Atomik kamaytirish (increment -1). firestore.rules natija 0 dan kam bo'lishiga yo'l
       qo'ymaydi, shuning uchun bir vaqtda yuborilgan so'rovlar bitta urinishni ikki marta
       ishlata olmaydi. */
    async commit() {
      const name = `projects/${PROJECT}/databases/(default)/documents/users/${user.uid}`;
      const c = await fsPost(':commit', user.token, {
        writes: [{
          update: { name, fields: {} },
          updateMask: { fieldPaths: [] },
          updateTransforms: [{ fieldPath: 'aiGeneratorUses', increment: { integerValue: '-1' } }],
          currentDocument: { exists: true }
        }]
      });
      if (c.ok) {
        const data = await c.json().catch(() => ({}));
        const t = data.writeResults && data.writeResults[0] && data.writeResults[0].transformResults && data.writeResults[0].transformResults[0];
        return t ? Number(t.integerValue ?? t.doubleValue ?? 0) : Math.max(0, fsNumber(first, 'aiGeneratorUses') - 1);
      }
      const text = (await c.text()).slice(0, 300);
      /* Rad etildi — urinishlar boshqa so'rov tomonidan tugatilgan bo'lishi mumkin */
      const now = await fsGet(`users/${user.uid}`, user.token).catch(() => null);
      if (now && fsNumber(now, 'aiGeneratorUses') <= 0) throw noCredits();
      console.warn('[api/ai] credit commit failed', c.status, text);
      throw new HttpError(409, "Urinishni hisobga olib bo'lmadi. Qayta urinib ko'ring.", 'credit-conflict');
    }
  };
}

function upstreamError(status, err) {
  const msg = String((err && err.message) || '').slice(0, 300);
  if (status === 401 || status === 403) return new HttpError(502, "AI kaliti (GROQ_API_KEY) noto'g'ri, muddati o'tgan yoki bloklangan.", 'bad-key', msg);
  if (status === 429) return new HttpError(429, "AI xizmati limiti vaqtincha tugadi. Birozdan so'ng qayta urinib ko'ring.", 'upstream-limit', msg);
  return new HttpError(502, 'AI xizmati vaqtincha javob bermayapti.', 'upstream', `${status}: ${msg}`);
}
const isModelError = (status, err) => {
  const t = `${err && err.code} ${err && err.type} ${err && err.message}`.toLowerCase();
  return status === 404 || /model_not_found|model_decommissioned|decommissioned|does not exist|not found|no longer supported/.test(t);
};

const ttsCache = new Map();
const TTS_CACHE_BYTES = 40 * 1024 * 1024;
async function groqSpeech(text, voice) {
  if (!process.env.GROQ_API_KEY) throw new HttpError(500, 'AI xizmati sozlanmagan: Vercel\'da GROQ_API_KEY qo\'shilmagan.', 'not-configured');
  let r;
  try {
    r = await fetch(GROQ_BASE + '/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({ model: TTS_MODEL, voice, input: text, response_format: 'wav' })
    });
  } catch (e) {
    throw new HttpError(502, "Ovoz xizmatiga ulanib bo'lmadi.", 'upstream', String(e.message || e));
  }
  if (r.ok) return Buffer.from(await r.arrayBuffer());
  const data = await r.json().catch(() => ({}));
  const err = data && data.error;
  console.error('[api/ai] tts', r.status, JSON.stringify(err || data).slice(0, 400));
  if (/terms/i.test(`${err && err.code} ${err && err.message}`)) {
    throw new HttpError(502, `Ovoz modeli yoqilmagan: Groq hisobida ${TTS_MODEL} shartlarini qabul qiling (console.groq.com/playground).`, 'tts-terms', String(err && err.message || '').slice(0, 300));
  }
  throw upstreamError(r.status, err);
}

async function groq(messages, { maxTokens = 400, temperature = 0.6, json = false } = {}) {
  if (!process.env.GROQ_API_KEY) throw new HttpError(500, 'AI xizmati sozlanmagan: Vercel\'da GROQ_API_KEY qo\'shilmagan.', 'not-configured');
  const order = workingModel ? [workingModel, ...MODELS.filter(m => m !== workingModel)] : MODELS;
  let lastErr = null;
  for (const model of order) {
    let useJson = json;
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = { model, messages, max_tokens: maxTokens, temperature };
      if (useJson) body.response_format = { type: 'json_object' };
      let r, data;
      try {
        r = await fetch(GROQ_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
          body: JSON.stringify(body)
        });
        data = await r.json().catch(() => ({}));
      } catch (e) {
        throw new HttpError(502, "AI xizmatiga ulanib bo'lmadi.", 'upstream', String(e.message || e));
      }
      if (r.ok) {
        workingModel = model;
        return String(data.choices?.[0]?.message?.content || '').trim();
      }
      const err = data && data.error;
      console.error('[api/ai] groq', model, r.status, JSON.stringify(err || data).slice(0, 400));
      /* JSON rejimini qo'llamaydigan model — oddiy rejimda qayta urinamiz */
      if (r.status === 400 && useJson && /response_format|json/i.test(String(err && err.message))) { useJson = false; continue; }
      lastErr = upstreamError(r.status, err);
      if (isModelError(r.status, err)) break; // keyingi model
      throw lastErr;
    }
  }
  throw lastErr || new HttpError(502, 'AI xizmati vaqtincha javob bermayapti.', 'upstream');
}

const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const unquote = (s) => s.replace(/^["'“”«»]+|["'“”«»]+$/g, '').trim();

const TASKS = {
  async example(body) {
    const en = str(body.en, 80), uz = str(body.uz, 120);
    if (!en) throw new HttpError(400, "So'z kiritilmagan");
    const text = await groq([
      { role: 'system', content: 'You write short, natural, beginner-friendly English example sentences. Reply with the sentence only.' },
      { role: 'user', content: `Word: "${en}"${uz ? ` (Uzbek meaning: "${uz}")` : ''}. Write ONE simple English sentence (max 14 words) that uses this word in that meaning.` }
    ], { maxTokens: 80, temperature: 0.7 });
    return { text: unquote(text.split('\n')[0]).slice(0, 300) };
  },

  async translate(body) {
    const text = str(body.text, 500);
    if (!text) throw new HttpError(400, 'Matn kiritilmagan');
    const out = await groq([
      { role: 'system', content: "You are a professional English→Uzbek translator. Translate into natural Uzbek (Latin script). Reply with the translation only." },
      { role: 'user', content: text }
    ], { maxTokens: 300, temperature: 0.2 });
    return { text: unquote(out).slice(0, 800) };
  },

  /* Diktant uchun: gap tarjimasi va har bir so'zning kontekstdagi ma'nosi */
  async gloss(body) {
    const text = str(body.text, 300);
    if (!text) throw new HttpError(400, 'Matn kiritilmagan');
    const raw = await groq([
      { role: 'system', content: 'You help Uzbek learners understand English sentences. Always reply with valid JSON only.' },
      { role: 'user', content: `Sentence: "${text}"\nReturn JSON: {"translation":"natural Uzbek translation (Latin script)","words":[{"en":"each English word of the sentence in order, without punctuation","uz":"its short Uzbek meaning in this sentence (1-3 words, Latin script)"}]}` }
    ], { maxTokens: 900, temperature: 0.2, json: true });
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) {
      const m = raw.match(/\{[\s\S]*\}/);
      try { parsed = m ? JSON.parse(m[0]) : null; } catch (e2) { parsed = null; }
    }
    const translation = unquote(str(parsed && parsed.translation, 800));
    if (!translation) throw new HttpError(502, "AI gapni tarjima qila olmadi", 'empty');
    const words = (parsed && Array.isArray(parsed.words) ? parsed.words : [])
      .map(w => ({ en: str(w && w.en, 60), uz: str(w && w.uz, 80) }))
      .filter(w => w.en)
      .slice(0, 60);
    return { text: translation, words };
  },

  async words(body, user) {
    const topic = str(body.topic, 80);
    const level = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].includes(body.level) ? body.level : 'B1';
    const count = Math.max(5, Math.min(40, parseInt(body.count, 10) || 10));
    if (!topic) throw new HttpError(400, 'Mavzu kiritilmagan');
    const admin = await isAdmin(user);
    const credit = admin ? null : await consumeGeneratorUse(user);

    const raw = await groq([
      { role: 'system', content: 'You create English vocabulary lists for Uzbek learners. Always reply with valid JSON only.' },
      { role: 'user', content: `Create ${count} useful English vocabulary items about the topic "${topic}" for CEFR level ${level}. Return JSON: {"words":[{"en":"word or short phrase (lowercase unless proper noun)","uz":"accurate Uzbek translation in Latin script","example":"one simple English example sentence"}]}. No duplicates.` }
    ], { maxTokens: 3500, temperature: 0.5, json: true });

    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) {
      const m = raw.match(/\[[\s\S]*\]/);
      parsed = m ? { words: JSON.parse(m[0]) } : null;
    }
    const seen = new Set();
    const words = (parsed && Array.isArray(parsed.words) ? parsed.words : [])
      .map(w => ({ en: str(w.en, 80), uz: str(w.uz, 150), example: str(w.example, 300) }))
      .filter(w => w.en && w.uz && !seen.has(w.en.toLowerCase()) && seen.add(w.en.toLowerCase()))
      .slice(0, count);
    if (!words.length) throw new HttpError(502, "AI so'zlarni yarata olmadi. Mavzuni o'zgartirib ko'ring.", 'empty');

    const usesLeft = credit ? await credit.commit() : null;
    return { words, usesLeft, unlimited: !credit };
  },

  /* Tabiiy ovoz: matn → audio/wav. Bir xil matn+ovoz server xotirasida keshlanadi. */
  async tts(body) {
    const voice = TTS_VOICES.includes(body.voice) ? body.voice : TTS_VOICES[0];
    /* Kvadrat qavslar Orpheus'da "ovoz yo'nalishi" — foydalanuvchi matnida ruxsat bermaymiz */
    const text = str(body.text, 200).replace(/[[\]<>]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text)) throw new HttpError(400, 'Matn kiritilmagan');
    const key = voice + '|' + text;
    const hit = ttsCache.get(key);
    if (hit) { ttsCache.delete(key); ttsCache.set(key, hit); return { audio: hit }; }
    const audio = await groqSpeech(text, voice);
    ttsCache.set(key, audio);
    let size = 0;
    for (const v of ttsCache.values()) size += v.length;
    for (const k of ttsCache.keys()) { if (size <= TTS_CACHE_BYTES) break; size -= ttsCache.get(k).length; ttsCache.delete(k); }
    return { audio };
  },

  /* Admin uchun: AI ulanishini tekshirish */
  async ping(body, user) {
    if (!(await isAdmin(user))) throw new HttpError(403, 'Faqat admin uchun', 'forbidden');
    const t0 = Date.now();
    const text = await groq([{ role: 'user', content: 'Reply with the single word: OK' }], { maxTokens: 5, temperature: 0 });
    const ms = Date.now() - t0;
    let tts = { ok: true, model: TTS_MODEL };
    try { await groqSpeech('OK', TTS_VOICES[0]); } catch (e) { tts = { ok: false, model: TTS_MODEL, error: e.message, code: e.code, detail: e.detail }; }
    return { ok: true, model: workingModel, reply: text, ms, tts };
  },

  async chat(body) {
    const msgs = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
    const clean = msgs
      .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
      .map(m => ({ role: m.role, content: str(m.content, 1200) }))
      .filter(m => m.content);
    if (!clean.length || clean[clean.length - 1].role !== 'user') throw new HttpError(400, 'Savol kiritilmagan');
    const text = await groq([
      { role: 'system', content: "You are AzWord AI — a friendly, patient English tutor for Uzbek speakers. Answer in Uzbek (Latin script) unless the user writes in English or asks otherwise. Explain vocabulary, grammar and usage clearly with short English examples. Keep answers concise (under 180 words), use simple formatting (short lines, '-' bullets). Politely decline topics unrelated to learning languages." },
      ...clean
    ], { maxTokens: 700, temperature: 0.6 });
    return { text: text.slice(0, 4000) };
  }
};

export default async function handler(req, res) {
  let reqUser = null;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
    catch (e) { throw new HttpError(400, "So'rov formati noto'g'ri", 'bad-request'); }
    if (!body || typeof body !== 'object') throw new HttpError(400, "So'rov formati noto'g'ri", 'bad-request');
    const task = TASKS[body.task] ? body.task : null;
    if (!task) throw new HttpError(400, "Noma'lum vazifa", 'bad-task');
    const user = await verifyToken(req);
    reqUser = user;
    rateLimit(user.uid, task);
    const result = await TASKS[task](body, user);
    if (result && result.audio) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', String(result.audio.length));
      return res.end(result.audio);
    }
    return res.status(200).json(result);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status >= 500) console.error('[api/ai]', e);
    const out = { error: e instanceof HttpError ? e.message : 'Server xatosi', code: e.code || 'error' };
    if (e.detail && reqUser && await isAdmin(reqUser).catch(() => false)) out.detail = e.detail;
    return res.status(status).json(out);
  }
}
