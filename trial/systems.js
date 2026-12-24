// Проба шага 3 «абсурд систем» (24.12.2026): база не нужна, в Telegram ничего не
// уходит, prompts/editor.md и рабочий фильтр не меняются.
// 1. Сверка вкуса: 20 историй с оценками владельца — нынешний фильтр и фильтр с его
//    примерами. Каждую историю оцениваем с примерами только из другой половины
//    списка: иначе модель подсматривала бы ответ.
// 2. Ленты: что новый отбор взял бы из свежих новостей.
// 3. Рифма: пять пар, один пост из двух новостей.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { chatJson } from '../lib/llm.js';
import { findMat } from '../lib/mat.js';
import { fetchFeed, excerpt, toIso, normalizeTitle } from '../scripts/parse.js';
import { NOMAT_RULE, PEOPLE_RULE, EDITOR_PROMPT, fetchArticleText, rewriteStory, stage1Messages } from '../scripts/filter.js';

const S = JSON.parse(readFileSync(new URL('./stories.json', import.meta.url), 'utf8'));
const SOLO = 8; // одна — с такой оценки
const MID = 5; // 5–7 — только в паре
const DAY = 24 * 3600 * 1000;
const PAIRS = [[6, 9, 'живой покойник'], [8, 5, 'камера обозналась'], [12, 7, 'помог и нарушил'], [18, 3, 'невыполнимое требование'], [14, 15, 'годы на бумажку']];
const FEEDS = [
  ['Reason', 'Запад', ['https://reason.com/latest/feed/']],
  ['Brighton and Hove News', 'Запад', ['https://www.brightonandhovenews.org/feed/']],
  ['The Guardian — местная власть', 'Запад', ['https://www.theguardian.com/society/localgovernment/rss']],
  ['GB News', 'Запад', ['https://www.gbnews.com/feeds/news.rss', 'https://www.gbnews.com/feeds/feed.rss', 'https://www.gbnews.com/feed']],
  ['FOX 4 Dallas', 'Запад', ['https://www.fox4news.com/rss/category/news', 'https://www.fox4news.com/rss.xml', 'https://www.fox4news.com/rss/category/local-news']],
  ['59.ru', 'СНГ', ['https://59.ru/rss-feeds/rss.xml']],
  ['E1', 'СНГ', ['https://www.e1.ru/rss-feeds/rss.xml']],
  ['НГС', 'СНГ', ['https://ngs.ru/rss-feeds/rss.xml']],
  ['Фонтанка', 'СНГ', ['https://fontanka.ru/rss-feeds/rss.xml']],
  ['BFM', 'СНГ', ['https://www.bfm.ru/news.rss']],
  ['Tengrinews', 'СНГ', ['https://tengrinews.kz/news.rss']],
];

const block = (list) =>
  '\n\n### Абсурд систем (якоря оценки, дополнение к БЛОКУ 1)\n\n' +
  'Смешон не человек, а правило: все действовали по инструкции, а вышел бред. Суды, мэрии, штрафы, ' +
  'справки, школы, корпорации. Не подходит: коррупция и воровство без нелепости, трагедии, война, репрессии, ' +
  'обычные новости о законах, тарифах и судах.\n\n' +
  list.map((s) => `- ${s.t} — **${s.mark}**`).join('\n') +
  '\n\nСуд, мэрия, штраф, полиция или ведомство в такой истории — ещё не политика и не криминал: safety_flag = false. ' +
  'Флаг остаётся за войной, репрессиями, партийной борьбой, насилием и гибелью людей.';
const ASK = '\n\nОцени новость по ЗАГОЛОВКУ';
const withAnchors = (msgs, list) => {
  if (!msgs.system.includes(ASK)) throw new Error('промпт этапа 1 изменился');
  return { ...msgs, system: msgs.system.replace(ASK, () => block(list) + ASK) };
};
const host = (u) => new URL(u).hostname.replace(/^www\./, '');
const short = (e) => String(e?.message || e).slice(0, 90);
async function pool(items, limit, fn) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const k = next++;
      for (let a = 0; ; a++) {
        try { out[k] = await fn(items[k], k); break; } catch (e) {
          if (a < 2) { await new Promise((r) => setTimeout(r, 2000 * (a + 1))); continue; }
          out[k] = { error: short(e) }; break;
        }
      }
    }
  }));
  return out;
}
const one = async (msgs) => {
  const r = await chatJson(msgs);
  return { score: Math.min(10, Math.max(0, Number(r.score) || 0)), flag: Boolean(r.safety_flag), absurd: Boolean(r.is_absurd) };
};
const zone = (x) => (x.flag || !x.absurd || x.score < MID ? 'нет' : x.score >= SOLO ? 'одна' : 'в паре');
const markZone = (m) => (m >= SOLO ? 'одна' : m >= MID ? 'в паре' : 'нет');
const show = (x) => (x.error ? x.error : `${x.score}${x.flag ? ' флаг' : ''}${x.absurd ? '' : ' не абсурд'} → ${zone(x)}`);
const L = ['# Проба: абсурд систем', '', `Запуск ${new Date().toISOString()}`, ''];

// --- 1 ---
await pool(S, 4, async (s) => {
  const art = await extract(s.url).catch(() => null);
  s.title = art?.title || s.t;
  s.text = (await fetchArticleText(s.url)) || null;
});
const input = (s) => ({ title: s.title, excerpt: (s.text || s.t).slice(0, 500), src: host(s.url) });
const now = await pool(S, 4, (s) => one(stage1Messages(input(s))));
const mine = await pool(S, 4, (s, k) => one(withAnchors(stage1Messages(input(s)), S.filter((_, j) => j % 2 !== k % 2 && j !== k))));
// половины: чётные/нечётные номера — это «Запад»/«СНГ», поэтому вторая сверка по другому делению
const half = (k) => Math.floor(k / 2) % 2;
const mixed = await pool(S, 4, (s, k) => one(withAnchors(stage1Messages(input(s)), S.filter((_, j) => half(j) !== half(k)))));
const agree = (arr) => arr.filter((x, k) => !x.error && zone(x) === markZone(S[k].mark)).length;
const mae = (arr) => (arr.reduce((a, x, k) => a + Math.abs((x.score || 0) - S[k].mark), 0) / S.length).toFixed(1);
L.push('## 1. Сверка вкуса', '', '| № | Владелец | Сейчас | С примерами (другая сторона) | С примерами (смешанная половина) | Текст | Заголовок |', '|---|---|---|---|---|---|---|');
S.forEach((s, k) => L.push(`| ${s.n} | ${s.mark} → ${markZone(s.mark)} | ${show(now[k])} | ${show(mine[k])} | ${show(mixed[k])} | ${s.text ? 'да' : 'нет'} | ${s.title.slice(0, 90).replace(/\|/g, '/')} |`));
L.push('', `Совпало решение: сейчас ${agree(now)}/20, другая сторона ${agree(mine)}/20, смешанная ${agree(mixed)}/20. Средний промах: ${mae(now)} / ${mae(mine)} / ${mae(mixed)}.`, '');
console.log(L.at(-2));

// --- 2 ---
L.push('## 2. Ленты', '', '| Лента | Свежих | За дней | Текст | Одна (8+) | В паре (5–7) | Флаг | Сбоев |', '|---|---|---|---|---|---|---|---|');
const seen = new Set(); const hits = []; const mids = [];
for (const [name, side, urls] of FEEDS) {
  let feed = null; const tried = [];
  for (const u of urls) { try { const f = await fetchFeed(u); if (f.items?.length) { feed = f; feed.u = u; break; } tried.push(`${u} пусто`); } catch (e) { tried.push(`${u} ${short(e)}`); } }
  if (!feed) { L.push(`| ${name} | — | — | ${tried.join('; ')} | | | | |`); continue; }
  const items = feed.items.map((it) => ({ name, side, title: String(it.title || '').trim(), url: [it.link, it.guid].find((v) => /^https?:/i.test(v || '')), date: toIso(it), ex: excerpt(it) || '' }))
    .filter((it) => it.title && it.url && it.date && Date.now() - Date.parse(it.date) < 10 * DAY)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 100);
  const fresh = items.filter((it) => { const t = normalizeTitle(it.title); if (seen.has(t)) return false; seen.add(t); return true; });
  const span = items.length ? (Date.now() - Date.parse(items.at(-1).date)) / DAY : 0;
  const sc = await pool(fresh, 8, async (it) => ({ ...it, ...(await one(withAnchors(stage1Messages({ title: it.title, excerpt: it.ex, src: host(it.url) }), S))) }));
  const good = sc.filter((x) => !x.error);
  const a = good.filter((x) => zone(x) === 'одна'); const b = good.filter((x) => zone(x) === 'в паре');
  let opened = 0; const probe = fresh.filter((_, i) => i % Math.max(1, Math.floor(fresh.length / 3)) === 0).slice(0, 3);
  for (const p of probe) if (await fetchArticleText(p.url)) opened++;
  hits.push(...a); mids.push(...b);
  L.push(`| ${name} | ${fresh.length} (повторов ${items.length - fresh.length}) | ${span.toFixed(1)} | ${opened}/${probe.length} | ${a.length} | ${b.length} | ${good.filter((x) => x.flag).length} | ${sc.length - good.length} | ${feed.u}`);
  console.log(L.at(-1));
}
L.push('', '### Вышли бы одни (8+)', '', ...hits.sort((x, y) => y.score - x.score).map((x) => `- ${x.score} · ${x.name} · ${x.date.slice(0, 10)} · ${x.title} · ${x.url}`));
L.push('', '### Ждали бы пары (5–7)', '', ...mids.sort((x, y) => y.score - x.score).map((x) => `- ${x.score} · ${x.name} · ${x.date.slice(0, 10)} · ${x.title} · ${x.url}`));

// --- 3 ---
L.push('', '## 3. Рифма: один пост из двух новостей', '');
const RHYME = {
  system:
    'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора (примеры авторского стиля).\n\n' + EDITOR_PROMPT +
    '\n\nСейчас — рифма: ОДИН пост из ДВУХ настоящих новостей на один мотив, одна из СНГ, другая с Запада.\n' +
    '- rewritten_title_ru: короткий заголовок, который накрывает обе истории (без мата);\n' +
    '- summary_ru: два коротких абзаца, в каждом одна история, 1–2 предложения. Каждый начинается с места: «В Далласе…», ' +
    '«В Ленинградской области…». Абзацы построены одинаково, чтобы рифма была слышна.\n' +
    'НИКАКОГО вывода, сравнения, морали и слов «а тем временем», «везде одинаково», «тоже»: читатель рифмует сам. Не больше 600 символов.\n' +
    `${NOMAT_RULE}\nНе называй по имени частных людей. СТРОГО: только факты из текстов. Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}\n\n${PEOPLE_RULE}`,
};
const rhymes = await pool(PAIRS, 3, async ([a, b, motif]) => {
  const [x, y] = [a, b].map((n) => S[n - 1]);
  const r = await chatJson({ ...RHYME, user: [x, y].map((s) => `НОВОСТЬ (${s.side}). КОРОТКО: ${s.t}\nТЕКСТ: ${(s.text || '').slice(0, 3000)}`).join('\n\n') });
  return { motif, ...r };
});
for (const r of rhymes) L.push(r.error ? `Ошибка: ${r.error}` : `**${r.rewritten_title_ru}** (${r.motif}; ${String(r.summary_ru).length} зн.; мат: ${findMat(`${r.rewritten_title_ru} ${r.summary_ru}`).length})\n\n${r.summary_ru}\n`);

// --- 4: одиночные посты нынешним рерайтом ---
L.push('## 4. Одиночные посты', '');
const singles = await pool([13, 14, 17, 10], 2, async (n) => {
  const s = S[n - 1];
  return { n, ...(await rewriteStory({ title: s.title, excerpt: s.text || s.t, src: host(s.url) })) };
});
for (const r of singles) L.push(r.error ? `Ошибка: ${r.error}` : `**№${r.n}. ${r.title}**\n\n${r.summary}\n`);

const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('systems.md', dir), `${L.join('\n')}\n`);
