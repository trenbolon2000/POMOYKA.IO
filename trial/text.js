// Подсчёт для шага 2 (24.12.2026): сколько постов в день останется, если не брать
// новости без текста статьи. Только чтение базы; в Telegram ничего не уходит.
//
// Новости — все, что прошли отбор и вышли за 14 полных суток по Москве (без «Абсурда
// власти»). Каждую статью открываем один раз тем же запросом, что и конвейер
// (article-extractor, без обхода защиты), с паузой между запросами. База не помнит,
// был ли текст при рерайте, поэтому это замер на сегодня.

import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { extract } from '@extractus/article-extractor';
import { db } from '../lib/db.js';
import { powerSourceIds, idList } from '../lib/power.js';

const DAYS = 14;
const DAY = 24 * 3600 * 1000;
const MSK = 3 * 3600 * 1000;
const PAUSE = Number(process.env.PAUSE_MS ?? 1500);
const to = Math.floor((Date.now() + MSK) / DAY) * DAY - MSK; // сегодня 00:00 МСК
const from = to - DAYS * DAY;
const dayOf = (t) => new Date(Date.parse(t) + MSK).toISOString().slice(0, 10);

// То же условие, что в fetchArticleText (scripts/filter.js), но с причиной отказа.
async function check(url) {
  let timer;
  try {
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 15_000); });
    const art = await Promise.race([extract(url), timeout]);
    const text = String(art?.content || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (text.includes('\uFFFD')) return { ok: false, why: 'нечитаемая кодировка' };
    return text.length > 120 ? { ok: true, chars: text.length } : { ok: false, why: `текст не найден (${text.length} зн.)` };
  } catch (e) {
    return { ok: false, why: String(e?.message || e).slice(0, 80) };
  } finally {
    clearTimeout(timer);
  }
}

const ids = await powerSourceIds(db);
const { data: rows, error } = await db
  .from('news')
  .select('original_url, title_original, title_rewritten, content_original, absurdity_score, posted_at, telegram_message_id, source:sources(name)')
  .not('source_id', 'in', idList(ids))
  .eq('posted_to_telegram', true)
  .gte('posted_at', new Date(from).toISOString())
  .lt('posted_at', new Date(to).toISOString())
  .order('posted_at', { ascending: true })
  .limit(1000);
if (error) throw error;

const items = [];
for (const r of rows) {
  const c = await check(r.original_url);
  items.push({ day: dayOf(r.posted_at), source: r.source?.name || '?', score: r.absurdity_score, title: r.title_rewritten, original: r.title_original, url: r.original_url, msg: r.telegram_message_id, rss: (r.content_original || '').trim().length, ...c });
  console.log(`${c.ok ? 'текст' : 'нет  '} ${r.source?.name} — ${r.title_original?.slice(0, 70)}${c.ok ? '' : ` — ${c.why}`}`);
  await sleep(PAUSE);
}

const days = Array.from({ length: DAYS }, (_, i) => new Date(from + i * DAY + MSK).toISOString().slice(0, 10));
const L = ['# Новости без текста статьи: 14 дней', '', `Запуск ${new Date().toISOString()}. Постов ${items.length}, с текстом ${items.filter((x) => x.ok).length}.`, ''];
L.push('| День (МСК) | Вышло | С текстом | Без текста |', '|---|---|---|---|');
for (const d of days) {
  const a = items.filter((x) => x.day === d);
  L.push(`| ${d} | ${a.length} | ${a.filter((x) => x.ok).length} | ${a.filter((x) => !x.ok).length} |`);
}
L.push('', '| Источник | Вышло | С текстом | Без текста |', '|---|---|---|---|');
for (const s of [...new Set(items.map((x) => x.source))].sort()) {
  const a = items.filter((x) => x.source === s);
  L.push(`| ${s} | ${a.length} | ${a.filter((x) => x.ok).length} | ${a.filter((x) => !x.ok).length} |`);
}
const why = {};
for (const x of items.filter((y) => !y.ok)) { const k = `${x.source}: ${x.why}`; why[k] = (why[k] || 0) + 1; }
L.push('', '## Почему нет текста', '', ...Object.entries(why).map(([k, n]) => `- ${n} × ${k}`));
L.push('', '## Без текста', '', ...items.filter((x) => !x.ok).map((x) => `- ${x.day} · ${x.score} · ${x.source} · строка RSS ${x.rss} зн. · ${x.title}`), '');
const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('text.md', dir), L.join('\n'));
writeFileSync(new URL('text.json', dir), `${JSON.stringify({ days, items }, null, 1)}\n`);
console.log(L.join('\n'));
