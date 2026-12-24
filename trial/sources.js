// Разведка лент для шага 3 (24.12.2026). Базу только читает (сколько записей в сутки
// приходит сейчас), в Telegram ничего не шлёт, ленты не подключает.
//
// Для каждого кандидата: открывается ли RSS с сервера GitHub; сколько новостей в
// неделю; открывается ли полный текст (тем же обычным запросом, что у конвейера, без
// обхода защиты); какие свежие истории подходят под «абсурд систем».

import { mkdirSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { db } from '../lib/db.js';
import { chatJson } from '../lib/llm.js';
import { fetchFeed, excerpt, toIso } from '../scripts/parse.js';

const DAY = 24 * 3600 * 1000;
const MAX_DAYS = 45;
const PER_FEED = 100; // записей на отбор моделью
const PROBE = 5; // статей на проверку полного текста
const TOP = 6; // лучших историй с ленты
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

// [название, сторона, главная страница (искать <link rel=alternate>), адреса RSS по порядку]
const FEEDS = [
  ['Reason — Brickbats', 'Запад', 'https://reason.com/tag/brickbats/', ['https://reason.com/tag/brickbats/feed/', 'https://reason.com/category/brickbats/feed/']],
  ['Reason — всё', 'Запад', 'https://reason.com/', ['https://reason.com/latest/feed/']],
  ['Techdirt', 'Запад', 'https://www.techdirt.com/', ['https://www.techdirt.com/feed/']],
  ['The Register — Offbeat', 'Запад', 'https://www.theregister.com/offbeat/', ['https://www.theregister.com/offbeat/headlines.atom']],
  ['The Guardian — Consumer champions', 'Запад', 'https://www.theguardian.com/money/series/consumer-champions', ['https://www.theguardian.com/money/series/consumer-champions/rss']],
  ['The Guardian — Local government', 'Запад', 'https://www.theguardian.com/society/localgovernment', ['https://www.theguardian.com/society/localgovernment/rss']],
  ['The Guardian — Consumer affairs', 'Запад', 'https://www.theguardian.com/money/consumer-affairs', ['https://www.theguardian.com/money/consumer-affairs/rss']],
  ['BBC — England', 'Запад', null, ['https://feeds.bbci.co.uk/news/england/rss.xml']],
  ['Local Government Lawyer', 'Запад', 'https://www.localgovernmentlawyer.co.uk/', ['https://www.localgovernmentlawyer.co.uk/?format=feed&type=rss']],
  ['Legal Cheek', 'Запад', 'https://www.legalcheek.com/', ['https://www.legalcheek.com/feed/']],
  ['Above the Law', 'Запад', 'https://abovethelaw.com/', ['https://abovethelaw.com/feed/']],
  ['Brighton and Hove News', 'Запад', 'https://www.brightonandhovenews.org/', ['https://www.brightonandhovenews.org/feed/']],
  ['MyLondon', 'Запад', 'https://www.mylondon.news/', ['https://www.mylondon.news/?service=rss', 'https://www.mylondon.news/news/?service=rss']],
  ['Birmingham Live', 'Запад', 'https://www.birminghammail.co.uk/', ['https://www.birminghammail.co.uk/news/?service=rss']],
  ['Bournemouth Echo', 'Запад', 'https://www.bournemouthecho.co.uk/', ['https://www.bournemouthecho.co.uk/news/rss/']],
  ['Ars Technica — Policy', 'Запад', null, ['https://feeds.arstechnica.com/arstechnica/tech-policy']],
  ['404 Media', 'Запад', 'https://www.404media.co/', ['https://www.404media.co/rss/']],
  ['CBC — Canada', 'Запад', null, ['https://www.cbc.ca/webfeed/rss/rss-canada']],
  ['RNZ — National', 'Запад', 'https://www.rnz.co.nz/', ['https://www.rnz.co.nz/rss/national.xml']],
  ['DW — Germany', 'Запад', null, ['https://rss.dw.com/rdf/rss-en-ger']],
  ['The Local — Germany', 'Запад', 'https://www.thelocal.de/', ['https://feeds.thelocal.com/rss/de']],
  ['BFM.ru', 'СНГ', 'https://www.bfm.ru/', ['https://www.bfm.ru/news.rss']],
  ['Фонтанка', 'СНГ', 'https://www.fontanka.ru/', ['https://www.fontanka.ru/fontanka.rss']],
  ['sud.ua', 'СНГ', 'https://sud.ua/ru', ['https://sud.ua/ru/rss', 'https://sud.ua/rss', 'https://sud.ua/ru/rss.xml', 'https://sud.ua/feed']],
  ['59.ru (Пермь)', 'СНГ', 'https://59.ru/', ['https://59.ru/rss-feeds/rss.xml', 'https://59.ru/rss/']],
  ['E1.ru (Екатеринбург)', 'СНГ', 'https://www.e1.ru/', ['https://www.e1.ru/rss-feeds/rss.xml', 'https://www.e1.ru/rss/']],
  ['НГС (Новосибирск)', 'СНГ', 'https://ngs.ru/', ['https://ngs.ru/rss-feeds/rss.xml', 'https://ngs.ru/rss/']],
  ['Peterburg2', 'СНГ', 'https://peterburg2.ru/', ['https://peterburg2.ru/rss/', 'https://peterburg2.ru/rss.xml']],
  ['Право.ru', 'СНГ', 'https://pravo.ru/', ['https://pravo.ru/rss/', 'https://pravo.ru/rss/news/']],
  ['РАПСИ', 'СНГ', 'https://rapsinews.ru/', ['https://rapsinews.ru/export/rss2/index.xml', 'https://rapsinews.ru/export/rss2/archive/index.xml']],
  ['Реальное время (Казань)', 'СНГ', 'https://realnoevremya.ru/', ['https://realnoevremya.ru/rss/yandex.xml', 'https://realnoevremya.ru/rss']],
  ['БИЗНЕС Online', 'СНГ', 'https://www.business-gazeta.ru/', ['https://www.business-gazeta.ru/rss.xml', 'https://www.business-gazeta.ru/rss']],
  ['Деловой Петербург', 'СНГ', 'https://www.dp.ru/', ['https://www.dp.ru/rss', 'https://www.dp.ru/exportnews.xml']],
  ['Т—Ж', 'СНГ', 'https://t-j.ru/', ['https://t-j.ru/feed/', 'https://t-j.ru/feed/rss/']],
  ['Московский комсомолец', 'СНГ', 'https://www.mk.ru/', ['https://www.mk.ru/rss/index.xml', 'https://www.mk.ru/rss/social/index.xml']],
  ['Лента.ру — Из жизни', 'СНГ', 'https://lenta.ru/rubrics/life/', ['https://lenta.ru/rss/news/life', 'https://lenta.ru/rss/articles/life']],
  ['Ura.ru', 'СНГ', 'https://ura.news/', ['https://ura.news/rss']],
  ['За рулём', 'СНГ', 'https://www.zr.ru/', ['https://www.zr.ru/rss/', 'https://www.zr.ru/export/rss/']],
  ['Onliner — Люди (Беларусь)', 'СНГ', 'https://people.onliner.by/', ['https://people.onliner.by/feed']],
  ['Onliner — Авто (Беларусь)', 'СНГ', 'https://auto.onliner.by/', ['https://auto.onliner.by/feed']],
  ['Tengrinews (Казахстан)', 'СНГ', 'https://tengrinews.kz/', ['https://tengrinews.kz/news.rss', 'https://tengrinews.kz/rss/']],
  ['Zakon.kz (Казахстан)', 'СНГ', 'https://www.zakon.kz/', ['https://www.zakon.kz/rss/', 'https://www.zakon.kz/rss.xml']],
  ['Газета.uz (Узбекистан)', 'СНГ', 'https://www.gazeta.uz/ru/', ['https://www.gazeta.uz/ru/rss/']],
  ['24.kg (Кыргызстан)', 'СНГ', 'https://24.kg/', ['https://24.kg/rss/']],
  ['Kaktus.media (Кыргызстан)', 'СНГ', 'https://kaktus.media/', ['https://kaktus.media/?rss', 'https://kaktus.media/rss']],
  ['Point.md (Молдова)', 'СНГ', 'https://point.md/ru/', ['https://point.md/ru/rss/', 'https://point.md/ru/novosti/rss/']],
  ['NewsMaker (Молдова)', 'СНГ', 'https://newsmaker.md/ru/', ['https://newsmaker.md/ru/feed/', 'https://newsmaker.md/feed/']],
  ['Думская (Одесса)', 'СНГ', 'https://dumskaya.net/', ['https://dumskaya.net/rss/', 'https://dumskaya.net/rss/all/']],
];

const RULE =
  'Ищем истории, где смешон не человек, а правило: все действовали по инструкции, а вышел бред. Суды, ' +
  'мэрии, штрафы, справки, школы, корпорации, программы.\n' +
  'Подходит: Пермь — на январскую жалобу о снеге ответили в июне и приложили фото зелёных деревьев. ' +
  'Нью-Милтон — штраф 1000 фунтов за коробку рядом с переполненными баками.\n' +
  'Не подходит: коррупция и воровство без нелепости, трагедии, война и армия, репрессии, обычные новости ' +
  'о законах, судах и тарифах без нелепости, чудак без системы.\n' +
  'Шкала: 8–10 — точное попадание, нелепость правила видна сразу; 5–7 — близко; 0–4 — не то.';

const plain = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const short = (e) => String(e?.message || e).slice(0, 90);

async function article(url) {
  let timer;
  try {
    const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 15_000); });
    const text = plain((await Promise.race([extract(url), t]))?.content);
    if (text.includes('\uFFFD')) return { why: 'кодировка' };
    return text.length > 120 ? { text } : { why: `текст не найден (${text.length} зн.)` };
  } catch (e) {
    return { why: short(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function discover(home) {
  try {
    const r = await fetch(home, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return { urls: [], why: `главная: HTTP ${r.status}` };
    const html = await r.text();
    const urls = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /application\/(rss|atom)\+xml/i.test(t))
      .map((t) => t.match(/href=["']?([^"'\s>]+)/i)?.[1]).filter(Boolean).map((h) => new URL(h.replace(/&amp;/g, '&'), home).href);
    return { urls: urls.slice(0, 3), why: urls.length ? '' : 'на главной нет ссылки на RSS' };
  } catch (e) {
    return { urls: [], why: `главная: ${short(e)}` };
  }
}

async function openFeed(home, urls) {
  const tried = [];
  const attempt = async (u) => {
    try {
      const feed = await fetchFeed(u);
      if (feed.items?.length) return { url: u, items: feed.items, tried };
      tried.push(`${u} — пусто`);
    } catch (e) {
      tried.push(`${u} — ${short(e)}`);
    }
    return null;
  };
  for (const u of urls) { const r = await attempt(u); if (r) return r; }
  if (home) {
    const d = await discover(home);
    if (d.why) tried.push(d.why);
    for (const u of d.urls.filter((x) => !urls.includes(x))) { const r = await attempt(u); if (r) return r; }
  }
  return { url: null, items: [], tried };
}

async function pool(items, limit, fn) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) { const k = next++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { error: short(e) }; } }
  }));
  return out;
}

async function study([name, side, home, urls]) {
  const f = await openFeed(home, urls);
  const r = { name, side, rss: f.url, tried: f.tried, total: f.items.length, perWeek: null, opened: 0, probed: 0, why: [], stories: [] };
  if (!f.url) { console.log(`НЕТ  ${name}: ${f.tried.join('; ')}`); return r; }
  const now = Date.now();
  const items = f.items
    .map((it) => ({ title: plain(it.title), url: [it.link, it.guid].find((v) => /^https?:/i.test(v || '')), date: toIso(it), ex: excerpt(it) || '' }))
    .filter((it) => it.title && it.url && it.date && now - Date.parse(it.date) < MAX_DAYS * DAY)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  r.fresh = items.length;
  if (!items.length) return r;
  const week = items.filter((it) => now - Date.parse(it.date) < 7 * DAY).length;
  const span = Math.max((now - Date.parse(items.at(-1).date)) / DAY, 0.25);
  r.spanDays = +span.toFixed(1);
  r.perWeek = span >= 7 ? week : Math.round((items.length / span) * 7); // лента короче недели — пересчёт

  const step = Math.max(1, Math.floor(items.length / PROBE));
  for (const it of items.filter((_, i) => i % step === 0).slice(0, PROBE)) {
    const a = await article(it.url);
    r.probed++;
    if (a.text) r.opened++; else r.why.push(a.why);
  }

  const cand = items.slice(0, PER_FEED);
  const groups = []; for (let i = 0; i < cand.length; i += 20) groups.push(cand.slice(i, i + 20));
  const scored = (await pool(groups, 2, async (g) => {
    const o = await chatJson({
      system: `Ты — редактор новостного канала. Рубрика «Абсурд систем». ${RULE}\nОцени каждую новость. Верни строгий JSON: {"items":[{"n": номер, "score": 0-10}]}`,
      user: g.map((it, i) => `${i + 1}. ${it.title} — ${it.ex.slice(0, 220)}`).join('\n'),
      temperature: 0,
    });
    return (o.items || []).map((x) => ({ ...g[Number(x.n) - 1], score: Number(x.score) || 0 })).filter((x) => x.url);
  })).flat().filter((x) => x && !x.error);
  r.hits = scored.filter((x) => x.score >= 7).length;
  r.screened = cand.length;

  for (const it of scored.filter((x) => x.score >= 5).sort((a, b) => b.score - a.score).slice(0, TOP)) {
    const a = await article(it.url);
    const s = { title: it.title, url: it.url, date: it.date.slice(0, 10), first: it.score, text: Boolean(a.text), why: a.why };
    try {
      const o = await chatJson({
        system:
          `Ты — точный новостной редактор. ${RULE}\nПо тексту верни строгий JSON: {"score": 0-10, "ru": "2–3 предложения по-русски: ` +
          'где, что случилось, в чём нелепость правила; только факты из текста, без оценок, шуток и мата, без имён частных людей", ' +
          '"motif": "мотив в 2–5 словах, например: штраф за чужой мусор", "event": "когда это случилось по тексту"}',
        user: `ЗАГОЛОВОК: ${it.title}\nТЕКСТ: ${(a.text || it.ex).slice(0, 6000)}`,
        temperature: 0,
      });
      Object.assign(s, { score: Number(o.score) || 0, ru: String(o.ru || ''), motif: String(o.motif || ''), event: String(o.event || '') });
    } catch (e) {
      s.error = short(e);
    }
    r.stories.push(s);
  }
  r.stories.sort((a, b) => (b.score || 0) - (a.score || 0));
  console.log(`ok   ${name}: ${r.perWeek}/нед, текст ${r.opened}/${r.probed}, попаданий ${r.hits} из ${r.screened}`);
  return r;
}

// Сколько записей приходит в фильтр сейчас — точка отсчёта для очереди.
let inflow = null;
try {
  const { count, error } = await db.from('news').select('id', { count: 'exact', head: true }).gte('fetched_at', new Date(Date.now() - 7 * DAY).toISOString());
  if (!error) inflow = +(count / 7).toFixed(1);
} catch { /* не критично */ }

const res = await pool(FEEDS, 5, study);
const L = ['# Разведка лент: «абсурд систем»', '', `Запуск ${new Date().toISOString()}. Сейчас в базу приходит ${inflow ?? '—'} записей в сутки.`, ''];
L.push('| Лента | Сторона | В неделю | Текст | Попаданий | RSS |', '|---|---|---|---|---|---|');
res.forEach((r, i) => L.push(`| ${r.name || FEEDS[i][0]} | ${FEEDS[i][1]} | ${r.perWeek ?? '—'}${r.spanDays < 7 ? ` (лента за ${r.spanDays} дн.)` : ''} | ${r.probed ? `${r.opened}/${r.probed}${r.why.length ? ` ${[...new Set(r.why)].join('; ')}` : ''}` : '—'} | ${r.hits ?? '—'} из ${r.screened ?? 0} | ${r.rss || r.error || r.tried?.join('; ')} |`));
for (const r of res.filter((x) => x.stories?.length)) {
  L.push('', `## ${r.name} (${r.side})`, '');
  for (const s of r.stories) L.push(`- **${s.score ?? '—'}** (${s.first}) · ${s.date} · ${s.motif || ''} · ${s.text ? 'текст' : `без текста: ${s.why}`}`, `  ${s.title}`, `  ${s.ru || s.error || ''} [событие: ${s.event || '—'}]`, `  ${s.url}`);
}
const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('sources.md', dir), `${L.join('\n')}\n`);
writeFileSync(new URL('sources.json', dir), `${JSON.stringify({ inflow, res }, null, 1)}\n`);
