// Проба на живых лентах (24.12.2026). Базы не касается, в Telegram ничего не шлёт.
// 1. Не тащит ли Flash без раздумий мусор: новые ленты и нынешние ленты канала.
// 2. Сам находит рифмы среди найденного и 20 историй владельца.
// 3. Те же посты двумя голосами — для слепого сравнения. Рифмы пишет Pro, одиночные — Flash
//    (так владелец выбрал вслепую).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { postMat } from '../lib/mat.js';
import { fetchFeed, excerpt, toIso, normalizeTitle } from '../scripts/parse.js';
import { NOMAT_RULE, PEOPLE_RULE, EDITOR_PROMPT, fetchArticleText, stage1Messages, stage2Messages } from '../scripts/filter.js';

const { LLM_BASE_URL, LLM_API_KEY } = process.env;
const S = JSON.parse(readFileSync(new URL('./stories.json', import.meta.url), 'utf8'));
const DAY = 24 * 3600 * 1000;
const OFF = { thinking: { type: 'disabled' } };
const THINK = { model: 'deepseek-flash', body: {} };
const FAST = { model: 'deepseek-flash', body: OFF };
const PRO = { model: 'deepseek-v4-pro', body: {} };
const FEEDS = [
  ['Reason', 'Запад', 'https://reason.com/latest/feed/'],
  ['Brighton and Hove News', 'Запад', 'https://www.brightonandhovenews.org/feed/'],
  ['GB News', 'Запад', 'https://www.gbnews.com/feeds/news.rss'],
  ['59.ru', 'СНГ', 'https://59.ru/rss-feeds/rss.xml'],
  ['E1', 'СНГ', 'https://www.e1.ru/rss-feeds/rss.xml'],
  ['НГС', 'СНГ', 'https://ngs.ru/rss-feeds/rss.xml'],
  ['Фонтанка', 'СНГ', 'https://fontanka.ru/rss-feeds/rss.xml'],
  ['BFM', 'СНГ', 'https://www.bfm.ru/news.rss'],
  ['Tengrinews', 'СНГ', 'https://tengrinews.kz/news.rss'],
];
const OLD = JSON.parse(readFileSync(new URL('../db/sources.json', import.meta.url), 'utf8'));
const NOW_FEEDS = (Array.isArray(OLD) ? OLD : OLD.sources).filter((s) => s.active && s.region !== 'POWER').map((s) => [s.name, '', s.rss_url]);
const host = (u) => new URL(u).hostname.replace(/^www\./, '');
const short = (e) => String(e?.message || e).slice(0, 90);

async function call(v, { system, user, temperature = 0.4 }) {
  const res = await fetch(`${LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(180_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LLM_API_KEY}` },
    body: JSON.stringify({ model: v.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature, response_format: { type: 'json_object' }, ...v.body }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 80)}`);
  const c = (await res.json()).choices?.[0]?.message?.content || '';
  const r = JSON.parse(c.match(/\{[\s\S]*\}/)?.[0] || 'null');
  if (!r) throw new Error('не JSON');
  return r;
}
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
const block = (list) =>
  '\n\n### Абсурд систем (якоря оценки, дополнение к БЛОКУ 1)\n\n' +
  'Смешон не человек, а правило: все действовали по инструкции, а вышел бред. Суды, мэрии, штрафы, справки, школы, корпорации. ' +
  'Не подходит: коррупция и воровство без нелепости, трагедии, война, репрессии, обычные новости о законах, тарифах и судах.\n\n' +
  list.map((s) => `- ${s.t} — **${s.mark}**`).join('\n') +
  '\n\nСуд, мэрия, штраф, полиция или ведомство в такой истории — ещё не политика и не криминал: safety_flag = false. ' +
  'Флаг остаётся за войной, репрессиями, партийной борьбой, насилием и гибелью людей. Важна сама нелепость правила, ' +
  'а не то, насколько смешно написан заголовок.';
const ASK = '\n\nОцени новость по ЗАГОЛОВКУ';
const msgs = (it, list) => {
  const m = stage1Messages({ title: it.title, excerpt: it.ex, src: host(it.url) });
  if (!m.system.includes(ASK)) throw new Error('промпт этапа 1 изменился');
  return list ? { ...m, system: m.system.replace(ASK, () => block(list) + ASK) } : m;
};
const rate = async (v, it, list) => {
  const r = await call(v, msgs(it, list));
  const score = Number(r.score) || 0; const flag = Boolean(r.safety_flag); const absurd = Boolean(r.is_absurd);
  return { score, flag, absurd, z: flag || !absurd || score < 5 ? 0 : score >= 8 ? 2 : 1 };
};
async function load([name, side, url], seen, max) {
  const f = await fetchFeed(url);
  const items = (f.items || []).map((it) => ({ name, side, title: String(it.title || '').trim(), url: [it.link, it.guid].find((v) => /^https?:/i.test(v || '')), date: toIso(it), ex: excerpt(it) || '' }))
    .filter((it) => it.title && it.url && it.date && Date.now() - Date.parse(it.date) < 10 * DAY)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, max);
  const span = items.length ? (Date.now() - Date.parse(items.at(-1).date)) / DAY : 0;
  return { span, items: items.filter((it) => { const t = normalizeTitle(it.title); if (seen.has(t)) return false; seen.add(t); return true; }) };
}
const L = ['# Проба на живых лентах', '', `Запуск ${new Date().toISOString()}`, ''];

// --- 0: 20 историй по короткому началу, как в RSS (в прошлой пробе модель видела 2500 знаков) ---
await pool(S, 4, async (s) => {
  s.title = (await extract(s.url).catch(() => null))?.title || s.t;
  s.text = (await fetchArticleText(s.url)) || null;
});
const half = (k) => Math.floor(k / 2) % 2;
const others = (k) => S.filter((_, j) => half(j) !== half(k));
for (const n of [500, 2500]) {
  const r = await pool(S, 5, (s, k) => rate(FAST, { title: s.title, ex: (s.text || s.t).slice(0, n), url: s.url }, others(k)));
  L.push(`Flash без раздумий, 20 историй, видит ${n} знаков: взял ${r.filter((x) => x.z > 0).length}; оценка 8+ у №${S.filter((_, k) => r[k].z === 2).map((s) => `${s.n} (владелец ${s.mark})`).join(', ') || '—'}`);
  console.log(L.at(-1));
}

// --- 1: ленты ---
async function feedTable(title, feeds, list, max) {
  L.push('', `## ${title}`, '', '| Лента | Новых | За дней | С раздумьями: 8+ / 5–7 | Без раздумий: 8+ / 5–7 | Сбоев |', '|---|---|---|---|---|---|');
  const seen = new Set(); const all = [];
  for (const f of feeds) {
    let d; try { d = await load(f, seen, max); } catch (e) { L.push(`| ${f[0]} | ${short(e)} | | | | |`); continue; }
    const a = await pool(d.items, 8, (it) => rate(THINK, it, list));
    const b = await pool(d.items, 8, (it) => rate(FAST, it, list));
    const c = (arr, z) => arr.filter((x) => x.z === z).length;
    d.items.forEach((it, k) => all.push({ ...it, a: a[k], b: b[k] }));
    L.push(`| ${f[0]} | ${d.items.length} | ${d.span.toFixed(1)} | ${c(a, 2)} / ${c(a, 1)} | ${c(b, 2)} / ${c(b, 1)} | ${[...a, ...b].filter((x) => x.error).length} |`);
    console.log(L.at(-1));
  }
  const s = (x) => (x.error ? 'сбой' : `${x.score}${x.flag ? ' флаг' : ''}${x.absurd ? '' : ' нет'}`);
  L.push('', 'Взял хотя бы один из двух (с раздумьями → без):', '', ...all.filter((x) => x.a.z > 0 || x.b.z > 0).sort((x, y) => (y.b.score || 0) - (x.b.score || 0)).map((x) => `- ${s(x.a)} → ${s(x.b)} · ${x.name} · ${x.date.slice(0, 10)} · ${x.title} · ${x.url}`));
  return all;
}
const fresh = await feedTable('Новые ленты, примеры владельца', FEEDS, S, 100);
await feedTable('Нынешние ленты канала, нынешний промпт', NOW_FEEDS, null, 60);

// --- 2: вторая сверка по полному тексту и суть одной фразой ---
const urls = new Set(S.map((s) => s.url));
const cand = fresh.filter((x) => x.b.z > 0 && !urls.has(x.url)).sort((x, y) => y.b.score - x.b.score).slice(0, 40);
const checked = await pool(cand, 5, async (x) => {
  const text = await fetchArticleText(x.url);
  if (!text) return { ...x, text: null };
  const r2 = await rate(FAST, { ...x, ex: text.slice(0, 2500) }, S);
  const g = await call(FAST, { system: 'Перескажи новость ОДНИМ предложением по-русски: место, что сделал человек, в чём нелепость правила. Только факты из текста. Верни строгий JSON: {"t": string}', user: `${x.title}\n${text}` });
  return { ...x, text, r2, t: String(g.t || x.title) };
});
L.push('', '## Вторая сверка: по полному тексту', '', ...checked.map((x) => (x.error ? `- сбой ${x.error}` : x.text ? `- ${x.b.score} → ${x.r2.score}${x.r2.flag ? ' флаг' : ''}${x.r2.absurd ? '' : ' нет'} · ${x.side} · ${x.name} · ${x.t} · ${x.url}` : `- ${x.b.score} · текст не открылся · ${x.name} · ${x.title}`)));

// --- 3: рифмы подбирает модель ---
const stock = [...checked.filter((x) => x.text && x.r2.z > 0).map((x) => ({ ...x, fresh: true })), ...S.map((s) => ({ ...s, fresh: false }))];
const pairs = await call(PRO, {
  system: 'Ты подбираешь РИФМЫ для канала абсурдных новостей: две настоящие истории, одна из СНГ, другая с Запада, в которых сработал ОДИН И ТОТ ЖЕ нелепый механизм (живого записали в мёртвые; за помощь оштрафовали; требуют документ, которого не бывает). ' +
    'Общая тема («обе про транспорт», «обе про штраф») — это НЕ рифма. Лучше меньше пар, но точных; если точных нет — пустой список. Каждая история не больше одного раза. ' +
    'Верни строгий JSON: {"pairs": [{"sng": number, "west": number, "motif": string, "strength": number 1-10}]}',
  user: stock.map((s, i) => `${i + 1}. [${s.side}] ${s.t}`).join('\n'),
}).catch((e) => ({ pairs: [], error: short(e) }));
const ok = (pairs.pairs || []).map((p) => ({ ...p, x: stock[p.sng - 1], y: stock[p.west - 1] })).filter((p) => p.x && p.y && p.x.side !== p.y.side).sort((a, b) => b.strength - a.strength);
L.push('', `## Рифмы, найденные моделью (в запасе ${stock.length}, новых ${stock.filter((s) => s.fresh).length})${pairs.error ? ` — ${pairs.error}` : ''}`, '', ...ok.map((p) => `- ${p.strength} · ${p.motif} · ${p.x.t}${p.x.fresh ? ' [новая]' : ''} // ${p.y.t}${p.y.fresh ? ' [новая]' : ''}`));

// --- 4: два голоса ---
const STRAIGHT =
  'Ключевую деталь называй прямо, без эвфемизмов: шутка про размер члена — это «размер члена», а не «мужское достоинство» и не «анатомия». ' +
  'Самую нелепую деталь ставь последней. Не заканчивай юридическим хвостом («решение обжалуют», «проводится проверка»). ' +
  'Если штраф или решение потом отменили — скажи об этом. Сроки и возраст не вычисляй сам: бери только те, что прямо названы в тексте.';
const DRY = 'ровный, почти протокольный тон';
const VOICE =
  'ЖИВОЙ ГОЛОС — важнее всего, что выше сказано про «формальный, почти протокольный» тон. Протокол был смешон рядом с матом; мата больше нет, и голый протокол звучит как машина. ' +
  'Пиши так, как умный знакомый с каменным лицом пересказывает историю за столом.\n' +
  '- Сначала место, потом человек: что он делал и чего хотел. Ведомство — просто «мэрия», «чиновники», «суд», без полных названий.\n' +
  '- Выкинь всё, без чего история понятна: имена и фамилии обычных людей, районы, фирмы, номера статей, даты. Оставь одну-две цифры, самые нелепые.\n' +
  '- Простые глаголы вместо канцелярита: «не пустили», «велели», «забыли», а не «отказано», «выдано требование», «расценили как».\n' +
  '- Фразы разной длины, хотя бы одна совсем короткая. Не начинай подряд две фразы одинаково.\n' +
  '- Возраст: «37-летний лондонец» или «бабушка 79 лет», НИКОГДА «Имя, 37». Деньги: «1000 фунтов», а не «£1,000». Названия фильмов — как в русском прокате.\n' +
  '- Заголовок короткий, до 70 знаков, и не пересказывает весь текст: последнюю нелепость прибереги для текста.\n' +
  '- Никаких шуток от себя, оценок и выводов.';
const alive = (sys) => { if (!sys.includes(DRY)) throw new Error('правило тона изменилось'); return `${sys.replace(DRY, 'ровный тон')}\n\n${VOICE}`; };
const rhyme = (x, y) => ({
  system: 'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора (примеры авторского стиля).\n\n' + EDITOR_PROMPT +
    '\n\nСейчас — рифма: ОДИН пост из ДВУХ настоящих новостей на один мотив, одна из СНГ, другая с Запада.\n' +
    '- rewritten_title_ru: короткий заголовок, который накрывает обе истории (без мата);\n' +
    '- summary_ru: два коротких абзаца, в каждом одна история, 1–2 предложения. Каждый начинается с места и точки: «Даллас.» Абзацы построены одинаково, чтобы рифма была слышна.\n' +
    'НИКАКОГО вывода, сравнения, морали и слов «а тем временем», «везде одинаково», «тоже»: читатель рифмует сам. Не больше 450 символов.\n' +
    `${NOMAT_RULE}\n${STRAIGHT}\nНе называй по имени частных людей. СТРОГО: только факты из текстов. Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}\n\n${PEOPLE_RULE}`,
  user: [x, y].map((s) => `НОВОСТЬ (${s.side}). КОРОТКО: ${s.t}\nТЕКСТ: ${(s.text || '').slice(0, 3500)}`).join('\n\n'),
});
const single = (s) => { const m = stage2Messages({ title: s.title, excerpt: s.text || s.t, src: host(s.url) }); return { ...m, system: `${m.system}\n\n${STRAIGHT}`, user: `${m.user}\nСУТЬ: ${s.t}` }; };
const rh = [...ok.filter((p) => p.x.fresh || p.y.fresh), ...ok.filter((p) => !p.x.fresh && !p.y.fresh)].slice(0, 4);
const solo = [...checked.filter((x) => x.text && x.r2.z > 0).sort((a, b) => b.r2.score - a.r2.score), ...[11, 3, 19, 2].map((n) => S[n - 1])].slice(0, 5);
const jobs = [
  ...rh.map((p) => ({ name: `Рифма: ${p.motif}`, v: PRO, m: rhyme(p.x, p.y), src: `${p.x.url} + ${p.y.url}` })),
  ...solo.map((s) => ({ name: `Одна: ${s.t.slice(0, 70)}`, v: THINK, m: single(s), src: s.url })),
];
const texts = await pool(jobs, 3, async (j) => [await call(j.v, j.m), await call(j.v, { ...j.m, system: alive(j.m.system) })]);
const key = [];
L.push('', '## Слепое сравнение голосов', '');
jobs.forEach((j, k) => {
  L.push(`### ${k + 1}. ${j.name}`, '');
  if (texts[k].error) { L.push(`сбой ${texts[k].error}`, ''); return; }
  const o = Math.random() < 0.5 ? [1, 0] : [0, 1];
  key.push(`${k + 1}: А — ${o[0] ? 'живой' : 'нынешний'}, Б — ${o[1] ? 'живой' : 'нынешний'}`);
  o.forEach((w, i) => {
    const t = String(texts[k][w].rewritten_title_ru || ''); const b = String(texts[k][w].summary_ru || '');
    L.push(`**${'АБ'[i]}. ${t}** (мат: ${postMat(t, b).length}, ${b.length} зн.${/[£$€]|\p{Lu}\p{Ll}+, \d{2}[,. ]/u.test(`${t} ${b}`) ? ', проверь возраст или валюту' : ''})\n\n${b}`, '');
  });
  L.push(`Источник: ${j.src}`, '');
});
L.push('## Ключ', '', ...key.map((x) => `- ${x}`));
const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('live.md', dir), `${L.join('\n')}\n`);
