/* Har bir sahifa uchun <link rel="modulepreload"> ro'yxatini yaratadi.
   Brauzer sahifa skriptini o'qishi bilan uning barcha import qilinadigan modullarini (shu jumladan
   Firebase SDK) bir vaqtda yuklay boshlaydi — "zanjir" bo'lib birin-ketin kutmaydi.
   Importlar o'zgarganda qayta ishga tushiring:  node scripts/gen-preload.mjs */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT_RE = /(?:^|[;\n])\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/g;
const START = '<!-- modulepreload:start -->';
const END = '<!-- modulepreload:end -->';

/* Faqat statik importlar (dinamik import() — keyinroq, kerak bo'lganda yuklanadi) */
function deps(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  if (/^https?:/.test(file)) {
    return seen; // Firebase SDK fayllari o'zaro import qiladi — asosiylari bevosita ro'yxatda
  }
  const src = readFileSync(join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1];
    if (/^https?:/.test(spec)) { seen.add(spec); continue; }
    const next = relative(ROOT, join(ROOT, dirname(file), spec)).replace(/\\/g, '/');
    if (existsSync(join(ROOT, next))) deps(next, seen);
  }
  return seen;
}

let changed = 0;
for (const html of readdirSync(ROOT).filter(f => f.endsWith('.html'))) {
  const path = join(ROOT, html);
  let text = readFileSync(path, 'utf8');
  const m = text.match(/<script type="module" src="([^"]+)"><\/script>/);
  if (!m) continue;
  const entry = m[1];
  const list = [...deps(entry)].filter(f => f !== entry);
  /* Firebase SDK birinchi — eng katta va eng chuqur bog'liqlik */
  list.sort((a, b) => (/^https/.test(b) ? 1 : 0) - (/^https/.test(a) ? 1 : 0));
  /* Firestore serveriga ulanish skriptlar yuklanayotganda o'rnatiladi (kirish sahifasidan tashqari hamma joyda kerak) */
  const pre = list.some(f => f.includes('firebase-firestore')) ? ['  <link rel="preconnect" href="https://firestore.googleapis.com" crossorigin>'] : [];
  const block = [START, ...pre, ...list.map(f => `  <link rel="modulepreload" href="${f}"${/^https/.test(f) ? ' crossorigin' : ''}>`), `  ${END}`].join('\n');
  const tag = m[0];
  if (text.includes(START)) text = text.replace(new RegExp(`${START}[\\s\\S]*?${END}`), block.replace(/^/, '').trimStart());
  else text = text.replace(tag, `${block}\n  ${tag}`);
  writeFileSync(path, text);
  changed++;
}
console.log(`modulepreload: ${changed} ta sahifa yangilandi`);
