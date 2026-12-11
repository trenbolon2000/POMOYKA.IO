// Проба «без мата» (11.12.2026). В базу ничего не пишет, в канал ничего не шлёт:
// ключей Telegram у этого workflow нет (.github/workflows/trial-nomat.yml).
//
// 1. Берёт 20 последних постов канала (без рубрики «Абсурд власти») и пишет каждый
//    заново — тот же рерайт, что в scripts/filter.js: те же материалы редактора
//    (prompts/editor.md), та же модель, та же температура. Отличие одно: правило
//    «ровно одно матерное слово» заменено правилом «без мата» (NOMAT_RULE ниже).
//    Рядом — текст, который реально вышел в канале.
// 2. Две справки из базы, только чтение, — для следующих шагов:
//    — какие матерные слова и где стоят в последних 200 постах;
//    — с какими оценками выходили посты за 14 дней (что сделает порог 7).
//
// Отчёт: trial/report/nomat.md (читать) и trial/report/nomat.json (данные).

import { mkdirSync, writeFileSync } from 'node:fs';
import { db } from '../lib/db.js';
import { chatJson } from '../lib/llm.js';
import { EDITOR_PROMPT, PEOPLE_RULE, fetchArticleText } from '../scripts/filter.js';
import { powerSourceIds, idList } from '../lib/power.js';
import { MAX_AGE_DAYS } from '../lib/config.js';
import { findMat, matFamily, lastSentence } from './mat.js';

const SAMPLE = 20; // постов для сравнения
const MAT_SAMPLE = 200; // постов для справки о мате
const SCORE_DAYS = 14; // дней для справки об оценках
const CHANNEL = 'pomoykaio';
const DAY = 24 * 3600 * 1000;

// --- Правило «без мата» (заменяет «ЖЁСТКОЕ ПРАВИЛО» про одно матерное слово) ---
export const NOMAT_RULE =
  'ГОЛОС БЕЗ МАТА. В summary_ru нет мата — ни целиком, ни со звёздочками, ни ' +
  'заменителей вроде «пипец», «капец», «охренеть», «офигеть», «хрен», «нафиг», ' +
  '«фигня», «блин»: заменитель — тот же мат, только детский. В примерах редактора ' +
  'выше мат есть — это прежняя версия голоса: бери из них ритм, порядок ' +
  '(место → герои → суть) и ровный, почти протокольный тон, а мат не переноси. ' +
  'Тон остаётся неформальным: короткие фразы, живой разговорный порядок слов; ' +
  'разговорное слово можно, если оно точнее книжного. Смешно должно быть от точной ' +
  'нелепой детали и от того, как спокойно о ней сказано. Лучше всего работает, когда ' +
  'самая нелепая деталь стоит последней. Не объясняй шутку, не подмигивай читателю, ' +
  'не добавляй выводов и морали.';

// Правило для живых людей — то же, что в scripts/filter.js, только первая часть
// говорит не о матерном слове, а о любой оценке и грубости. Вторая часть (слухи
// и обвинения) берётся из filter.js дословно.
const RUMOR_FROM = 'Слух оставляй слухом';
if (!PEOPLE_RULE.includes(RUMOR_FROM)) throw new Error('PEOPLE_RULE в filter.js изменился — обнови пробу');
export const PEOPLE_RULE_NOMAT =
  'ПРАВИЛО ДЛЯ ЖИВЫХ ЛЮДЕЙ. Оценки, ярлыки и грубые слова — только про ситуацию, ' +
  'событие или их итог; никогда — про названного живого человека, его внешность, ' +
  'тело, семью или работу. ' +
  PEOPLE_RULE.slice(PEOPLE_RULE.indexOf(RUMOR_FROM));

// Тот же stage2Messages из scripts/filter.js, кроме двух правил выше.
export function stage2NoMat({ title, excerpt, src }) {
  return {
    system:
      'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора ' +
      '(якоря оценки и примеры авторского стиля). Перенеси авторский стиль из ' +
      'примеров.\n\n' +
      EDITOR_PROMPT +
      '\n\nПо исходной новости сделай:\n' +
      '- rewritten_title_ru: хлёсткий заголовок на русском (без мата);\n' +
      '- summary_ru: РОВНО один абзац, максимум 4 предложения. Только суть — ' +
      'второстепенные детали, лишние даты и цифры отбрось, даже если они есть ' +
      'в источнике.\n' +
      `${NOMAT_RULE}\n` +
      'СТРОГО: не добавляй фактов, цифр, цитат и деталей, которых нет в исходном ' +
      'тексте. Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}' +
      `\n\n${PEOPLE_RULE_NOMAT}`,
    user: `ЗАГОЛОВОК: ${title}\nТЕКСТ: ${excerpt || '(нет)'}\nИСТОЧНИК: ${src}`,
  };
}

// Та же проверка длины, что в violatesRules (scripts/filter.js), плюс «ни одного
// матерного слова и заменителя» вместо «ровно одно».
export function noMatProblem(summary) {
  const s = summary || '';
  const bad = findMat(s);
  if (bad.length) return `есть мат или заменитель мата: ${bad.map((b) => `«${b.word}»`).join(', ')}`;
  const sentences = s.split(/[.!?]+(\s|$)/).filter((x) => x && x.trim().length > 3).length;
  if (s.length > 550 || sentences > 5) return 'слишком длинно, нужен один абзац до 4 предложений';
  return null;
}

const host = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

// Как в filter.js: полный текст статьи, при неудаче — выжимка из RSS; одна
// попытка переписать, если правило нарушено.
async function rewriteNoMat(row) {
  const src = `${host(row.original_url)}${row.source?.name ? ` (${row.source.name})` : ''}`;
  const article = await fetchArticleText(row.original_url);
  const msgs = stage2NoMat({ title: row.title_original || '', excerpt: article || row.content_original || '', src });

  let out = await chatJson(msgs);
  let problem = noMatProblem(out.summary_ru);
  let attempts = 1;
  const first = String(out.summary_ru || '').trim();
  if (problem) {
    out = await chatJson({
      system: msgs.system,
      user:
        `${msgs.user}\n\nТвой предыдущий вариант summary_ru нарушил правило: ${problem}.\n` +
        `Прежний текст: «${out.summary_ru}»\n` +
        'Перепиши: без мата и без заменителей мата, один абзац, максимум 4 предложения. Тот же JSON.',
    });
    problem = noMatProblem(out.summary_ru);
    attempts = 2;
  }
  return {
    full_text: Boolean(article),
    title: String(out.rewritten_title_ru || '').trim(),
    summary: String(out.summary_ru || '').trim(),
    first_try: attempts > 1 ? first : null,
    attempts,
    problem,
  };
}

// Параллельно, но не больше limit запросов сразу; при сбое — до двух повторов.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const k = next++;
      for (let attempt = 0; ; attempt++) {
        try {
          out[k] = await fn(items[k]);
          break;
        } catch (e) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
            continue;
          }
          out[k] = { error: e?.message || String(e) };
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Просмотры с публичной страницы канала (t.me/s/…): сколько людей видят посты
// сейчас — точка отсчёта для следующих шагов.
async function channelViews() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`https://t.me/s/${CHANNEL}`, { signal: ctrl.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const html = await res.text();
    const views = {};
    for (const chunk of html.split('data-post="').slice(1)) {
      const id = chunk.match(/^[^/"]+\/(\d+)"/)?.[1];
      const v = chunk.match(/tgme_widget_message_views">([^<]+)</)?.[1];
      if (id && v && !(id in views)) views[id] = v.trim();
    }
    const counters = {};
    for (const m of html.matchAll(/counter_value">([^<]+)<\/span>\s*<span class="counter_type">([^<]+)</g)) {
      counters[m[2].trim()] = m[1].trim();
    }
    return { views, counters };
  } catch (e) {
    return { error: e.message };
  } finally {
    clearTimeout(timer);
  }
}
const viewsNum = (v) => {
  const m = String(v || '').match(/^([\d.]+)\s*([KM])?$/i);
  if (!m) return null;
  return Math.round(Number(m[1]) * (m[2] ? (m[2].toUpperCase() === 'K' ? 1e3 : 1e6) : 1));
};

const mskDate = (iso) =>
  new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Moscow' }).format(new Date(iso));
const mskTime = (iso) =>
  new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }).format(
    new Date(iso),
  );
const bucket = (s) => (s < 5 ? '≤4' : s < 6 ? '5' : s < 7 ? '6' : s < 8 ? '7' : '8+');
const BUCKETS = ['≤4', '5', '6', '7', '8+'];
const top = (m) => [...m].sort((a, b) => b[1] - a[1]);
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');

async function main() {
  const started = new Date();
  const powerIds = await powerSourceIds(db);
  const notPower = (q) => (powerIds.length ? q.not('source_id', 'in', idList(powerIds)) : q);

  // --- 1. Двадцать последних постов: как вышло → без мата ---
  const { data: posts, error } = await notPower(
    db
      .from('news')
      .select(
        'id, original_url, title_original, content_original, title_rewritten, content_summary, absurdity_score, posted_at, telegram_message_id, source:sources(name)',
      )
      .eq('posted_to_telegram', true)
      .not('content_summary', 'is', null),
  )
    .order('posted_at', { ascending: false })
    .limit(SAMPLE);
  if (error) throw error;
  console.log(`Постов для сравнения: ${posts.length}`);

  const rewrites = await pool(posts, 4, rewriteNoMat);
  const channel = await channelViews();
  if (channel.error) console.log(`Просмотры: не удалось (${channel.error})`);
  const pairs = posts.map((p, i) => {
    const b = rewrites[i] || {};
    console.log(`${b.error ? 'ERR ' : b.problem ? 'RULE' : 'ok  '} ${String(p.title_rewritten).slice(0, 70)}${b.error ? ` — ${b.error}` : ''}`);
    return {
      post: p.telegram_message_id ? `https://t.me/${CHANNEL}/${p.telegram_message_id}` : null,
      views: channel.views?.[p.telegram_message_id] ?? null,
      posted_at: p.posted_at,
      score: p.absurdity_score,
      source: p.source?.name || host(p.original_url),
      url: p.original_url,
      title_original: p.title_original,
      title: p.title_rewritten,
      before: p.content_summary,
      before_mat: findMat(p.content_summary),
      after_title: b.title || null,
      after: b.summary || null,
      after_mat: b.summary ? findMat(b.summary) : [],
      first_try: b.first_try || null,
      attempts: b.attempts || 0,
      full_text: b.full_text ?? null,
      problem: b.error ? `ошибка: ${b.error}` : b.problem || null,
    };
  });

  // --- 2. Справка: мат в последних 200 постах ---
  const { data: recent, error: e2 } = await notPower(
    db.from('news').select('content_summary, posted_at').eq('posted_to_telegram', true).not('content_summary', 'is', null),
  )
    .order('posted_at', { ascending: false })
    .limit(MAT_SAMPLE);
  if (e2) throw e2;
  const words = new Map();
  const families = new Map();
  const subs = new Map();
  const mat = { posts: recent.length, zero: 0, one: 0, more: 0, in_last_sentence: 0 };
  for (const r of recent) {
    const found = findMat(r.content_summary);
    const m = found.filter((x) => x.kind !== 'заменитель');
    for (const x of found.filter((y) => y.kind === 'заменитель')) subs.set(x.word, (subs.get(x.word) || 0) + 1);
    if (!m.length) mat.zero++;
    else if (m.length === 1) mat.one++;
    else mat.more++;
    for (const x of m) {
      words.set(x.word, (words.get(x.word) || 0) + 1);
      families.set(matFamily(x.word), (families.get(matFamily(x.word)) || 0) + 1);
    }
    if (m.length && findMat(lastSentence(r.content_summary)).some((x) => x.kind !== 'заменитель')) mat.in_last_sentence++;
  }
  mat.period = recent.length ? [recent.at(-1).posted_at, recent[0].posted_at] : null;
  mat.words = top(words);
  mat.families = top(families);
  mat.substitutes = top(subs);

  // --- 3. Справка: оценки постов за 14 дней и очередь сейчас ---
  const since = new Date(Date.now() - SCORE_DAYS * DAY).toISOString();
  const { data: scored, error: e3 } = await notPower(
    db.from('news').select('absurdity_score, posted_at').eq('posted_to_telegram', true).gte('posted_at', since),
  )
    .order('posted_at', { ascending: true })
    .limit(2000);
  if (e3) throw e3;
  const byDay = new Map();
  for (const r of scored) {
    const d = mskDate(r.posted_at);
    if (!byDay.has(d)) byDay.set(d, Object.fromEntries(BUCKETS.map((k) => [k, 0])));
    byDay.get(d)[bucket(Number(r.absurdity_score) || 0)]++;
  }
  const freshSince = new Date(Date.now() - MAX_AGE_DAYS * DAY).toISOString();
  const { data: queue, error: e4 } = await notPower(
    db
      .from('news')
      .select('absurdity_score')
      .eq('posted_to_telegram', false)
      .eq('safety_flag', false)
      .gte('absurdity_score', 5)
      .not('title_rewritten', 'is', null)
      .not('content_summary', 'is', null)
      .gte('source_published_at', freshSince),
  ).limit(2000);
  if (e4) throw e4;
  const queueBy = Object.fromEntries(BUCKETS.map((k) => [k, 0]));
  for (const r of queue) queueBy[bucket(Number(r.absurdity_score) || 0)]++;
  const scores = { days: [...byDay].map(([day, b]) => ({ day, ...b })), queue: queueBy };

  // --- Отчёт ---
  const report = {
    started: started.toISOString(),
    model: process.env.LLM_MODEL,
    rule: NOMAT_RULE,
    people_rule: PEOPLE_RULE_NOMAT,
    pairs,
    mat,
    scores,
    channel,
  };
  const dir = new URL('./report/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('nomat.json', dir), `${JSON.stringify(report, null, 1)}\n`);
  writeFileSync(new URL('nomat.md', dir), renderMd(report));

  const ok = pairs.filter((p) => p.after && !p.problem).length;
  console.log(`\nГотово: без мата и в длину ${ok} из ${pairs.length}; отчёт — trial/report/nomat.md`);
}

function renderMd(r) {
  const L = [];
  const clean = r.pairs.filter((p) => p.after && !p.problem).length;
  const retried = r.pairs.filter((p) => p.attempts > 1).length;
  L.push('# Проба «без мата» — 20 последних постов', '');
  L.push(`Запуск: ${r.started} (сервер GitHub Actions), модель ${r.model}. В базу ничего не записано, в канал ничего не отправлено.`, '');
  L.push(
    'Промпт — тот же рерайт, что в `scripts/filter.js` (материалы редактора из `prompts/editor.md`, та же модель и температура). ' +
      'Отличие одно: правило «ровно одно матерное слово» заменено правилом ниже.',
    '',
  );
  L.push(`> ${r.rule}`, '');
  L.push(`Итог: без мата и в норме по длине — **${clean} из ${r.pairs.length}**; со второй попытки — ${retried}.`, '');

  r.pairs.forEach((p, i) => {
    L.push(`## ${i + 1}. ${p.title || p.title_original}`, '');
    const meta = [
      `оценка ${p.score}`,
      p.source,
      p.posted_at ? `вышел ${mskTime(p.posted_at)} МСК` : null,
      p.views != null ? `просмотров ${p.views}` : null,
      p.post ? `[пост](${p.post})` : null,
      `[источник](${p.url})`,
    ];
    L.push(meta.filter(Boolean).join(' · '), '');
    L.push(`**Как вышло** (${p.before.length} зн.${p.before_mat.length ? `; мат: ${p.before_mat.map((m) => m.word).join(', ')}` : ''}):`, '');
    L.push(`> ${p.before}`, '');
    L.push(`**Без мата** (${p.after ? `${p.after.length} зн.` : '—'}${p.attempts > 1 ? ', со второй попытки' : ''}${p.full_text === false ? ', по выжимке из RSS' : ''}):`, '');
    L.push(`> ${p.after || '—'}`, '');
    if (p.problem) L.push(`⚠️ ${p.problem}`, '');
  });

  const m = r.mat;
  L.push('---', '', `## Справка 1. Мат в последних ${m.posts} постах`, '');
  if (m.period) L.push(`Посты с ${mskDate(m.period[0])} по ${mskDate(m.period[1])}.`, '');
  L.push(`Ровно одно матерное слово — ${m.one} (${pct(m.one, m.posts)}), ни одного — ${m.zero}, больше одного — ${m.more}.`);
  L.push(`Мат в последней фразе — ${m.in_last_sentence} из ${m.one + m.more}.`, '');
  L.push('| Слово | Раз |', '|---|---|');
  for (const [w, n] of m.words.slice(0, 15)) L.push(`| ${w} | ${n} |`);
  L.push('');
  L.push(`По корням: ${m.families.map(([f, n]) => `${f} ${n}`).join(', ')}.`, '');
  if (m.substitutes.length) L.push(`Заменители мата: ${m.substitutes.map(([w, n]) => `${w} ${n}`).join(', ')}.`, '');

  const s = r.scores;
  L.push(`## Справка 2. Оценки постов за ${SCORE_DAYS} дней (для порога)`, '');
  L.push(`| День (МСК) | ${BUCKETS.join(' | ')} | всего | 7 и выше |`, `|---|${BUCKETS.map(() => '---').join('|')}|---|---|`);
  let all = 0;
  let hi = 0;
  for (const d of s.days) {
    const total = BUCKETS.reduce((a, k) => a + d[k], 0);
    const high = d['7'] + d['8+'];
    all += total;
    hi += high;
    L.push(`| ${d.day} | ${BUCKETS.map((k) => d[k]).join(' | ')} | ${total} | ${high} |`);
  }
  L.push('');
  L.push(`Всего постов ${all}, из них с оценкой 7 и выше — ${hi} (${pct(hi, all)}); в среднем ${s.days.length ? (hi / s.days.length).toFixed(1) : '—'} в день.`, '');
  L.push(`Очередь сейчас (переписаны, ждут слота): ${BUCKETS.map((k) => `${k}: ${s.queue[k]}`).join(', ')}.`, '');

  const c = r.channel || {};
  L.push(`## Справка 3. Просмотры (публичная страница t.me/s/${CHANNEL})`, '');
  if (c.error) {
    L.push(`Не удалось прочитать страницу: ${c.error}.`, '');
  } else {
    const list = Object.entries(c.views || {})
      .map(([id, v]) => ({ id: Number(id), v, n: viewsNum(v) }))
      .filter((x) => x.n != null)
      .sort((a, b) => a.id - b.id);
    const sorted = list.map((x) => x.n).sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
    L.push(`Счётчики канала: ${Object.entries(c.counters || {}).map(([k, v]) => `${k} ${v}`).join(', ') || '—'}.`);
    if (list.length) {
      L.push(`Постов на странице: ${list.length} (№${list[0].id}–${list.at(-1).id}); просмотров: медиана ${median}, от ${sorted[0]} до ${sorted.at(-1)}.`, '');
      L.push(`По постам: ${list.map((x) => `№${x.id} — ${x.v}`).join(', ')}.`, '');
    } else {
      L.push('Просмотров на странице не нашлось.', '');
    }
  }
  return `${L.join('\n')}\n`;
}

main().catch((e) => {
  console.error('Фатальная ошибка:', e);
  process.exit(1);
});
