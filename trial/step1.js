// Проба шага 1 «без мата» на рабочем коде (24.12.2026). В базу ничего не пишет,
// в канал и владельцу ничего не шлёт: ключей Telegram у этого workflow нет.
// 1. Очередь: что ждёт публикации и где в текстах остался мат.
// 2. Пять самых свежих новостей, прошедших отбор (без ручного выбора), — заново,
//    тем же rewriteStory, что в конвейере.
// Рубрику проверяет scripts/power.js --dry (следующий шаг workflow).

import { mkdirSync, writeFileSync } from 'node:fs';
import { db } from '../lib/db.js';
import { postMat } from '../lib/mat.js';
import { MAX_AGE_DAYS } from '../lib/config.js';
import { powerSourceIds, idList } from '../lib/power.js';
import { fetchArticleText, rewriteStory, REWRITE_THRESHOLD } from '../scripts/filter.js';

const words = (r) => postMat(r.title_rewritten, r.content_summary).map((m) => m.word).join(', ');
const COLS = 'original_url, title_original, content_original, title_rewritten, content_summary, absurdity_score, posted_to_telegram, fetched_at, source_published_at, source:sources(name)';
const powerIds = await powerSourceIds(db);
const ready = () =>
  db.from('news').select(COLS).gte('absurdity_score', REWRITE_THRESHOLD).eq('safety_flag', false)
    .not('title_rewritten', 'is', null).not('content_summary', 'is', null);
const get = async (q) => {
  const { data, error } = await q;
  if (error) throw error;
  return data;
};

const day = 24 * 3600 * 1000;
const L = ['# Проба шага 1: без мата', '', `Запуск: ${new Date().toISOString()}`, '', '## Очередь', ''];
const queue = await get(ready().not('source_id', 'in', idList(powerIds)).eq('posted_to_telegram', false).gte('source_published_at', new Date(Date.now() - MAX_AGE_DAYS * day).toISOString()).limit(1000));
const power = await get(ready().in('source_id', powerIds).eq('posted_to_telegram', false).gte('fetched_at', new Date(Date.now() - 30 * day).toISOString()).limit(100));
for (const [name, rows] of [['Новости', queue], ['«Абсурд власти»', power]]) {
  L.push(`${name}: ждут публикации ${rows.length}, из них с матом ${rows.filter(words).length}.`, '');
  for (const r of rows) L.push(`- ${words(r) ? `МАТ (${words(r)})` : 'чисто'} · ${r.absurdity_score} · ${r.title_rewritten}`);
  L.push('');
}

L.push('## Пять свежих примеров', '');
const fresh = await get(ready().not('source_id', 'in', idList(powerIds)).order('fetched_at', { ascending: false }).limit(5));
for (const [i, r] of fresh.entries()) {
  L.push(`### ${i + 1}. ${r.title_original}`, '', `${r.source?.name} · оценка ${r.absurdity_score} · ${r.posted_to_telegram ? 'уже вышла' : 'в очереди'} · ${r.original_url}`, '');
  L.push(`**Сейчас:** ${r.title_rewritten}`, '', `> ${r.content_summary}`, '');
  try {
    const article = await fetchArticleText(r.original_url);
    const src = `${new URL(r.original_url).hostname.replace(/^www\./, '')} (${r.source?.name})`;
    const rw = await rewriteStory({ title: r.title_original || '', excerpt: article || r.content_original || '', src });
    L.push(`**Без мата:** ${rw.title}`, '', `> ${rw.summary}`, '');
    L.push(`${article ? 'полный текст статьи' : 'только строка из RSS'}; ${rw.retried ? 'со второй попытки' : 'с первой попытки'}; ${rw.mat.length ? 'МАТ ОСТАЛСЯ — в очередь не пойдёт' : 'мата нет'}; нарушения: ${rw.problem || 'нет'}`, '');
  } catch (e) {
    L.push(`Ошибка: ${e.message}`, '');
  }
}
const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('step1.md', dir), `${L.join('\n')}\n`);
console.log(L.join('\n'));
