// Рифма «СНГ — Запад»: один пост из двух новостей, без вывода — читатель рифмует сам.
//
// Новости лент SYS-* с оценкой 5–7 ждут в запасе до RHYME_WAIT_DAYS дней (кладёт
// их scripts/filter.js). Здесь модель ищет среди них точную пару и пишет
// пост. Пара становится одной записью: текст — у новости СНГ, вторая уходит
// из запаса, её название и ссылка — в app_state. Публикует scripts/post.js.
//
// Модель зовём не чаще раза в RHYME_EVERY_HOURS часов и только если в запасе есть
// новое. Запуск: node --env-file=.env scripts/rhyme.js

import { pathToFileURL } from 'node:url';
import { db } from '../lib/db.js';
import { chatJson, LONG } from '../lib/llm.js';
import { isPeak, loadBudget, saveSpend } from '../lib/budget.js';
import { postMat } from '../lib/mat.js';
import { getState, setState } from '../lib/state.js';
import { RHYME_KEY, loadStock, sideOf } from '../lib/rhyme.js';
import { RHYME_EVERY_HOURS, RHYME_MIN_STRENGTH } from '../lib/config.js';
import { DIRECT_RULE, EDITOR_PROMPT, NOMAT_RULE, PEOPLE_RULE, fetchArticleText } from './filter.js';

const KEEP_PAIRS_DAYS = 90;
const MAX_CHARS = 450;

export const pairMessages = (stock) => ({
  system:
    'Ты подбираешь РИФМЫ для канала абсурдных новостей: две настоящие истории, одна из СНГ, другая с Запада, ' +
    'в которых сработал ОДИН И ТОТ ЖЕ нелепый механизм (живого записали в мёртвые; за помощь оштрафовали; ' +
    'требуют документ, которого не бывает). Общая тема («обе про транспорт», «обе про штраф») — это НЕ рифма. ' +
    'Лучше меньше пар, но точных; если точных нет — пустой список. Каждая история не больше одного раза. ' +
    'Верни строгий JSON: {"pairs": [{"sng": number, "west": number, "motif": string, "strength": number 1-10}]}',
  user: stock.map((s, i) => `${i + 1}. [${sideOf(s.source?.region)}] ${s.content_summary}`).join('\n'),
});

export const rhymeMessages = (a, b) => ({
  system:
    'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора (примеры авторского стиля).\n\n' +
    EDITOR_PROMPT +
    '\n\nСейчас — рифма: ОДИН пост из ДВУХ настоящих новостей на один мотив, одна из СНГ, другая с Запада.\n' +
    '- rewritten_title_ru: короткий заголовок, который накрывает обе истории (без мата);\n' +
    '- summary_ru: два коротких абзаца, в каждом одна история, 1–2 предложения. Каждый начинается с места и ' +
    'точки: «Даллас.» Абзацы построены одинаково, чтобы рифма была слышна.\n' +
    'НИКАКОГО вывода, сравнения, морали и слов «а тем временем», «везде одинаково», «тоже»: читатель рифмует ' +
    'сам. Компактный текст всегда лучше развёрнутого: не больше 350 знаков.\n' +
    `${NOMAT_RULE}\n${DIRECT_RULE}\nНе называй по имени частных людей. СТРОГО: только факты из текстов. ` +
    `Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}\n\n${PEOPLE_RULE}`,
  user: [a, b]
    .map((s) => `НОВОСТЬ (${sideOf(s.source?.region)}). КОРОТКО: ${s.content_summary}\nТЕКСТ: ${s.text.slice(0, 3500)}`)
    .join('\n\n'),
});

// Что не так с текстом рифмы; null — всё в порядке.
export function rhymeProblem(title, summary) {
  const bad = postMat(title, summary);
  if (bad.length) return `есть мат или заменитель мата: ${bad.map((b) => `«${b.word}»`).join(', ')}`;
  if (!title || summary.split(/\n+/).filter((p) => p.trim()).length !== 2) return 'нужен заголовок и ровно два абзаца';
  if (summary.length > MAX_CHARS) return 'слишком длинно, нужно до 350 знаков';
  return null;
}

async function write(a, b) {
  const msgs = rhymeMessages(a, b);
  let user = msgs.user;
  for (let i = 0; i < 2; i++) {
    const r = await chatJson({ ...msgs, user }, LONG);
    const title = String(r.rewritten_title_ru || '').trim();
    const summary = String(r.summary_ru || '').trim();
    const problem = rhymeProblem(title, summary);
    if (!problem) return { title, summary };
    console.log(`Рифма, попытка ${i + 1}: ${problem}`);
    user = `${msgs.user}\n\nТвой предыдущий вариант нарушил правило: ${problem}.\nЗаголовок: «${title}»\nТекст: «${summary}»\nПерепиши. Тот же JSON.`;
  }
  return null; // два раза не вышло — обе новости остаются в запасе
}

async function main(now = Date.now()) {
  if (isPeak(now) || (await loadBudget(db, now)).left() <= 0) {
    console.log('Рифма: час двойной цены или дневной потолок расходов — позже.');
    return;
  }
  const state = (await getState(db, RHYME_KEY)) || {};
  const hours = state.checked ? (now - Date.parse(state.checked)) / 3600_000 : Infinity;
  if (hours < RHYME_EVERY_HOURS) {
    console.log(`Рифма: искали ${hours.toFixed(1)} ч назад, рано.`);
    return;
  }
  const stock = await loadStock(db, now);
  const sides = new Set(stock.map((s) => sideOf(s.source?.region)));
  const known = new Set(state.stock || []);
  if (sides.size < 2 || !stock.some((s) => !known.has(s.id))) {
    console.log(`Рифма: в запасе ${stock.length}, новых пар искать не из чего.`);
    return;
  }

  const r = await chatJson(pairMessages(stock), LONG);
  const used = new Set();
  const found = (Array.isArray(r.pairs) ? r.pairs : [])
    .map((p) => ({ ...p, a: stock[Number(p.sng) - 1], b: stock[Number(p.west) - 1] }))
    .filter((p) => p.a && p.b && sideOf(p.a.source?.region) === 'СНГ' && sideOf(p.b.source?.region) === 'Запад')
    .sort((x, y) => y.strength - x.strength);
  console.log(`Рифма: в запасе ${stock.length}, найдено пар ${found.length}`);

  const pairs = Object.fromEntries(
    Object.entries(state.pairs || {}).filter(([, p]) => now - Date.parse(p.at) < KEEP_PAIRS_DAYS * 24 * 3600_000),
  );
  const next = { checked: new Date(now).toISOString(), stock: stock.map((s) => s.id), pairs };
  for (const p of found) {
    const tag = `${p.strength} · ${p.motif}`;
    if (!(Number(p.strength) >= RHYME_MIN_STRENGTH)) { console.log(`— ${tag}: неточная, не берём`); continue; }
    if (used.has(p.a.id) || used.has(p.b.id)) continue;
    [p.a.text, p.b.text] = await Promise.all([fetchArticleText(p.a.original_url), fetchArticleText(p.b.original_url)]);
    if (!p.a.text || !p.b.text) { console.log(`— ${tag}: статья не открылась`); continue; }
    const post = await write(p.a, p.b);
    if (!post) continue;
    used.add(p.a.id).add(p.b.id);
    // Запись поста — новость СНГ: она в тексте первая, и её источник в подписи тоже первый.
    const [first, second] = [p.a, p.b];
    // Порядок важен: сначала вторая ссылка, потом текст — без неё рифма в канал не выйдет.
    pairs[first.id] = { id: second.id, name: second.source.name, url: second.original_url, at: new Date(now).toISOString() };
    await setState(db, RHYME_KEY, next);
    for (const [id, patch] of [[second.id, { content_summary: null }], [first.id, { title_rewritten: post.title, content_summary: post.summary }]]) {
      const { error } = await db.from('news').update(patch).eq('id', id);
      if (error) throw error;
    }
    console.log(`РИФМА ${tag} — ${post.title}`);
  }
  await setState(db, RHYME_KEY, next);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((e) => {
      console.error('Рифма не отработала:', e.message || e);
      process.exitCode = 1;
    })
    .finally(() => saveSpend(db).catch((e) => console.error(`Расход не записан: ${e.message}`)));
}
