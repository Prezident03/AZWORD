/* AzWord · admin uchun ma'lumot amallari */
import {
  db, collection, doc, getDoc, getDocs, setDoc, updateDoc, addDoc, deleteDoc, query, where, orderBy, limit,
  serverTimestamp, increment, writeBatch, getCountFromServer, Timestamp, getDocFromServer, deleteField
} from './firebase.js';
import { leaderboardData } from './data.js';

const col = (kind) => (kind === 'book' ? 'books' : 'folders');

export async function counts() {
  const safe = (q) => getCountFromServer(q).then(s => s.data().count).catch(() => null);
  const dayAgo = Timestamp.fromMillis(Date.now() - 86400e3);
  const weekAgo = Timestamp.fromMillis(Date.now() - 7 * 86400e3);
  const [users, active1, active7, books, publicFolders, personal] = await Promise.all([
    safe(collection(db, 'users')),
    safe(query(collection(db, 'users'), where('lastSeen', '>=', dayAgo))),
    safe(query(collection(db, 'users'), where('lastSeen', '>=', weekAgo))),
    safe(collection(db, 'books')),
    safe(query(collection(db, 'folders'), where('isAdmin', '==', true))),
    safe(query(collection(db, 'folders'), where('isAdmin', '==', false)))
  ]);
  return { users, active1, active7, books, publicFolders, personal };
}

export async function listUsers(n = 1000) {
  const snap = await getDocs(query(collection(db, 'users'), limit(n)));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

/* Foydalanuvchini tahrirlash — reyting hujjati ham sinxron yangilanadi */
export async function adminUpdateUser(uid, patch, current) {
  const b = writeBatch(db);
  b.update(doc(db, 'users', uid), patch);
  const merged = { ...current, ...patch };
  b.set(doc(db, 'leaderboard', uid), leaderboardData(merged));
  await b.commit();
  return merged;
}

/* Kitob yoki umumiy bo'lim */
export async function saveContainer(kind, id, data) {
  const clean = { ...data, updatedAt: serverTimestamp() };
  if (id) { await updateDoc(doc(db, col(kind), id), clean); return id; }
  const base = kind === 'book'
    ? { topicCount: 0, wordCount: 0 }
    : { uid: 'admin', isAdmin: true, topicCount: 0, wordCount: 0 };
  const ref = await addDoc(collection(db, col(kind)), { ...base, ...clean, createdAt: serverTimestamp() });
  return ref.id;
}
export async function saveTopic(kind, id, topicId, data) {
  if (topicId) { await updateDoc(doc(db, col(kind), id, 'topics', topicId), data); return topicId; }
  const b = writeBatch(db);
  const ref = doc(collection(db, col(kind), id, 'topics'));
  b.set(ref, { ...data, wordCount: 0, createdAt: serverTimestamp() });
  b.update(doc(db, col(kind), id), { topicCount: increment(1) });
  await b.commit();
  return ref.id;
}
/* So'z sonlarini haqiqiy holatga keltirish (hisoblagichlar adashgan bo'lsa) */
export async function recount(kind, id) {
  const topics = await getDocs(collection(db, col(kind), id, 'topics'));
  let total = 0;
  const b = writeBatch(db);
  for (const t of topics.docs) {
    const n = (await getCountFromServer(collection(db, col(kind), id, 'topics', t.id, 'words'))).data().count;
    total += n;
    b.update(t.ref, { wordCount: n });
  }
  /* Mavzusiz so'zlar faqat bo'limlarda bo'ladi (kitoblarda bu kolleksiya yo'q va qoidalar uni o'qishga ruxsat bermaydi) */
  const direct = kind === 'book' ? 0 : (await getCountFromServer(collection(db, col(kind), id, 'words'))).data().count;
  b.update(doc(db, col(kind), id), { wordCount: total + direct, topicCount: topics.size });
  await b.commit();
  return { words: total + direct, topics: topics.size };
}

/* ── Kitobni JSON fayldan to'liq import qilish ─────────────
   Fayl: { format: 'azword-book@1', book: { title }, units: [{ number, title, words: [{ en, uz, pos, example }] }] }
   - Mavzu unit raqami bo'yicha topiladi (nomidagi yoki tartibidagi raqam), yo'q bo'lsa yaratiladi
   - Mavzuda bor so'zlar (inglizchasi bo'yicha) qayta qo'shilmaydi
   - fillEmpty: mavjud so'zning bo'sh tarjima/misol/turkum maydonlari fayldagi qiymat bilan to'ldiriladi */
const POS_NAMES = { n: 'noun', v: 'verb', adj: 'adjective', adv: 'adverb', pron: 'pronoun', prep: 'preposition', conj: 'conjunction', phr: 'phrase' };
const normEn = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function validateBookFile(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.units)) throw new Error("Fayl formati noto'g'ri: \"units\" ro'yxati topilmadi");
  const units = data.units.map((u, i) => {
    const number = Number(u.number) || i + 1;
    const words = (Array.isArray(u.words) ? u.words : []).map(w => ({
      en: String(w.en || '').trim().slice(0, 120),
      uz: String(w.uz || '').trim().slice(0, 200),
      example: String(w.example || '').trim().slice(0, 400),
      pos: POS_NAMES[w.pos] || (Object.values(POS_NAMES).includes(w.pos) ? w.pos : '')
    })).filter(w => w.en && w.uz);
    return { number, title: String(u.title || `Unit ${number}`).trim().slice(0, 80), words };
  }).filter(u => u.words.length);
  if (!units.length) throw new Error("Faylda so'z topilmadi");
  return { title: String(data.book && data.book.title || ''), units, total: units.reduce((s, u) => s + u.words.length, 0) };
}
const unitNumber = (t) => {
  const m = String(t.title || '').match(/\d+/);
  return m ? Number(m[0]) : (Number(t.order) || null);
};
export async function importBook(kind, id, parsed, { fillEmpty = true, onProgress } = {}) {
  const stats = { topicsCreated: 0, added: 0, updated: 0, skipped: 0 };
  const topicsSnap = await getDocs(collection(db, col(kind), id, 'topics'));
  const byNum = new Map();
  const topicCounts = new Map(); // topicId -> so'zlar soni (hisoblagichlar uchun)
  topicsSnap.docs.forEach(d => {
    topicCounts.set(d.id, Number(d.data().wordCount) || 0);
    const n = unitNumber(d.data());
    if (n && !byNum.has(n)) byNum.set(n, d.id);
  });
  let done = 0;
  for (const unit of parsed.units) {
    let topicId = byNum.get(unit.number);
    if (!topicId) {
      const ref = doc(collection(db, col(kind), id, 'topics'));
      await setDoc(ref, { title: unit.title, order: unit.number, wordCount: 0, createdAt: serverTimestamp() });
      topicId = ref.id;
      byNum.set(unit.number, topicId);
      stats.topicsCreated++;
    }
    const wordsCol = collection(db, col(kind), id, 'topics', topicId, 'words');
    const existing = new Map();
    (await getDocs(wordsCol)).docs.forEach(d => existing.set(normEn(d.data().en), d));
    const b = writeBatch(db);
    const base = Date.now();
    unit.words.forEach((w, i) => {
      const cur = existing.get(normEn(w.en));
      if (!cur) {
        const data = { en: w.en, uz: w.uz, example: w.example, createdAt: Timestamp.fromMillis(base + i) };
        if (w.pos) data.pos = w.pos;
        b.set(doc(wordsCol), data);
        existing.set(normEn(w.en), true);
        stats.added++;
        return;
      }
      if (cur === true) { stats.skipped++; return; }
      const old = cur.data();
      const patch = {};
      if (fillEmpty) {
        if (!String(old.uz || '').trim() && w.uz) patch.uz = w.uz;
        if (!String(old.example || '').trim() && w.example) patch.example = w.example;
        if (!old.pos && w.pos) patch.pos = w.pos;
      }
      if (Object.keys(patch).length) { b.update(cur.ref, patch); stats.updated++; } else stats.skipped++;
    });
    b.update(doc(db, col(kind), id, 'topics', topicId), { wordCount: existing.size });
    topicCounts.set(topicId, existing.size);
    await b.commit();
    done++;
    if (onProgress) onProgress(done, parsed.units.length);
  }
  const direct = kind === 'book' ? 0 : (await getDocs(collection(db, col(kind), id, 'words'))).size;
  let total = direct;
  topicCounts.forEach(n => { total += n; });
  await updateDoc(doc(db, col(kind), id), { wordCount: total, topicCount: topicCounts.size });
  return stats;
}

/* Oddiy kolleksiyalar: shop, achievements, announcements */
export async function listCol(name, order = null) {
  const snap = await getDocs(order ? query(collection(db, name), orderBy(order, 'desc'), limit(100)) : collection(db, name));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
export async function saveDoc(name, id, data) {
  if (id) { await setDoc(doc(db, name, id), data, { merge: true }); return id; }
  const ref = await addDoc(collection(db, name), data);
  return ref.id;
}
export async function removeDoc(name, id) { await deleteDoc(doc(db, name, id)); }

export async function saveSettings(patch) {
  await setDoc(doc(db, 'settings', 'main'), patch, { merge: true });
}
export async function readSettings() {
  const [s, a] = await Promise.all([getDoc(doc(db, 'settings', 'main')), getDoc(doc(db, 'settings', 'admins'))]);
  const main = s.exists() ? s.data() : {};
  const emails = a.exists() && Array.isArray(a.data().emails) ? a.data().emails : [];
  const legacy = Array.isArray(main.admins) ? main.admins : [];
  return { ...main, admins: [...new Set([...emails, ...legacy])] };
}
/* Adminlar ro'yxati yopiq hujjatda saqlanadi (settings/main hammaga ochiq) */
export async function saveAdmins(emails) {
  const b = writeBatch(db);
  b.set(doc(db, 'settings', 'admins'), { emails });
  b.set(doc(db, 'settings', 'main'), { admins: deleteField() }, { merge: true });
  await b.commit();
}
export { serverTimestamp, Timestamp };

/* Eski versiyadan o'tish: har bir foydalanuvchi uchun reyting hujjatini yaratadi
   va yangi hisoblagichlarni (wordsMastered) eski ma'lumotlardan to'ldiradi. */
export async function migrateUsers(onProgress) {
  const users = await listUsers(5000);
  let done = 0, migrated = 0;
  for (let i = 0; i < users.length; i += 200) {
    const b = writeBatch(db);
    for (const u of users.slice(i, i + 200)) {
      let cur = u;
      /* Eski versiyadagi haftalik yulduzlar hech qachon nolga tushmagan — yangi haftalik reytingdan chiqaramiz */
      if (typeof u.sessionsCount !== 'number' && (u.weeklyStars || u.weekKey)) {
        b.update(doc(db, 'users', u.id), { weeklyStars: 0, weekKey: '' });
        cur = { ...cur, weeklyStars: 0, weekKey: '' };
      }
      if (typeof u.wordsMastered !== 'number') {
        const mastered = Math.min(Number(u.totalPerfectWords) || 0, Number(u.stars) || 0);
        b.update(doc(db, 'users', u.id), { wordsMastered: mastered });
        cur = { ...cur, wordsMastered: mastered };
        migrated++;
      }
      if (cur.photoBase64 && /^data:image\//.test(cur.photoBase64) && !cur.photoThumb && typeof document !== 'undefined') {
        const { thumbFromDataUrl } = await import('./ui.js');
        const photoThumb = await thumbFromDataUrl(cur.photoBase64);
        if (photoThumb) { b.update(doc(db, 'users', u.id), { photoThumb }); cur = { ...cur, photoThumb }; }
      }
      b.set(doc(db, 'leaderboard', u.id), leaderboardData(cur));
      done++;
    }
    await b.commit();
    if (onProgress) onProgress(done, users.length);
  }
  return { total: users.length, migrated };
}
/* Firebase'dagi qoidalar repodagi firestore.rules bilan mosmi? (yangi qoidalar talab qiladigan o'qishlar) */
export async function checkRules(uid) {
  const probes = [
    ["So'z statistikasi (takrorlash)", doc(db, 'users', uid, 'wordStats', '__probe')],
    ['Mavzu progressi', doc(db, 'users', uid, 'progress', '__probe')],
    ['Reyting', doc(db, 'leaderboard', '__probe')]
  ];
  const failed = [];
  for (const [name, ref] of probes) {
    try { await getDocFromServer(ref); } catch (e) { if (e && e.code === 'permission-denied') failed.push(name); }
  }
  return failed;
}
export async function leaderboardCount() {
  return getCountFromServer(collection(db, 'leaderboard')).then(s => s.data().count).catch(() => null);
}
