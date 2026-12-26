// «Джекпот»: вышедшие новости сами ложатся в колоду игры (@PomoykaJackpotbot).
//
// Игра складывает заголовок из трёх кусков: кто — что сделал — кого или что. Здесь
// модель режет на них каждую новость, которая вышла в канале: одиночную, «Абсурд
// власти», а рифму («Обмен опытом») — на две карточки. Тексты не переписываем: в игру
// идёт то, что вышло. Карточки лежат в ветке jackpot, их раз в час забирает сервер
// игры. Первые 116 карточек (новости по 9 ноября 2026) вшиты в саму игру.
//
// Карточку нельзя удалить или перенумеровать: по номерам живут ссылки игроков и их
// покупки. Новая карточка входит в игру со следующего дня по Москве.
//
// Карточки, нарезанные вручную, лежат в db/jackpot-cuts.json (ключ — id новости): они
// важнее модели и ничего не стоят. Так исправлена первая нарезка, 26.12.2026.
//
// Запуск: DECK_DIR=папка_ветки node --env-file=.env scripts/jackpot.js

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db } from '../lib/db.js';
import { isPeak, loadBudget, saveSpend } from '../lib/budget.js';
import { chatJson, FAST } from '../lib/llm.js';
import { postMat } from '../lib/mat.js';
import { loadPairs } from '../lib/rhyme.js';

const DAYS = 45; // насколько старые посты смотрим; ноябрьские без карточек сюда входят
const FIRST_POST = '2026-11-10T00:00:00Z'; // всё, что раньше, уже вшито в игру
const FIRST_NUMBER = 1001; // номера вшитых карточек и кусков — до 120
const CHUNK = 8; // новостей в одном запросе
// Другая версия — колода собирается заново. Менять только до того, как игра начала её
// брать: у вышедших карточек номера постоянные.
const DECK_VERSION = 2;
const MAX_TRIES = 2; // не режется два запуска подряд — новость в игру не идёт
const FORMS = ['m', 'f', 'n', 'pl'];

const RULES =
  'Три куска новости: who — кто, did — что сделал, whom — кого или что. Подряд они читаются как заголовок этой новости. ' +
  'Барабаны смешивают куски РАЗНЫХ новостей, поэтому каждый кусок должен грамматически подходить к любому чужому.\n' +
  '- who: именительный падеж, 1–4 слова. Герой новости или тот, кто чудит: ведомство, мэрия, суд — тоже герой. g — род: "m", "f", "n" или "pl".\n' +
  '- did: глагол прошедшего времени во всех четырёх родах, 1–5 слов. После него должен стоять ВИНИТЕЛЬНЫЙ падеж: «оштрафовал», «нашёл в коробке», ' +
  '«вышел замуж за», «семь лет проверял». Если предлог нужен, он последнее слово did и тоже требует винительного («за», «на», «про», «в»).\n' +
  '- whom: винительный падеж, 1–4 слова, сам по себе смешной и понятный.\n' +
  // Ошибки первой нарезки, 26.12.2026.
  'Частые ошибки:\n' +
  '— кто кого: «79-летняя британка | оштрафовала за | салфетку» — ложь, оштрафовали её. Верно: «Инспектор | оштрафовал за салфетку | 79-летнюю британку»;\n' +
  '— whom в чужом падеже: «рассекретил чертежи | бункера» → «рассекретил | бункер для пришельцев»; «пришёл с | пакетом» → «пришёл, надев | пакет»; «очнулась в | параличе» → возьми другую деталь;\n' +
  '— whom — придаточное («что смерть красива») → «похвалил | собственную смерть»;\n' +
  '— повтор: «позвали ведьм | ведьм» → «позвали в офис | ведьм»;\n' +
  '— настоящее или будущее время («удержат», «держат») — только прошедшее.\n' +
  'Без местоимений («его», «свою»), без точек и кавычек по краям, без мата. Смысл не искажай: подряд куски говорят правду об этой новости. ' +
  'Обычных людей по имени не называй: «79-летняя британка», «житель Уфы»; известных — можно. ' +
  'Обвинений в преступлениях в кусках быть не должно: барабан припишет их другому.\n';

// Образцы — карточки, которые уже в игре.
const SAMPLES = [
  ['35-летняя медсестра', 'f', ['вышел замуж за', 'вышла замуж за', 'вышло замуж за', 'вышли замуж за'], 'автобус'],
  ['Жители Дамарискотты', 'pl', ['принял за бигфута', 'приняла за бигфута', 'приняло за бигфута', 'приняли за бигфута'], 'бородача в меховой куртке'],
  ['Пассажир с Кубы', 'm', ['пронёс в штанах', 'пронесла в штанах', 'пронесло в штанах', 'пронесли в штанах'], 'десять живых птиц'],
  ['Французские власти', 'pl', ['запретил пловцу пересечь', 'запретила пловцу пересечь', 'запретило пловцу пересечь', 'запретили пловцу пересечь'], 'Ла-Манш по пути домой'],
].map(([text, g, d, whom]) => ({ who: { text, g }, did: Object.fromEntries(FORMS.map((f, i) => [f, d[i]])), whom }));

const SHAPE = '{"cards": [{"n": номер, "title": string, "who": {"text": string, "g": string}, "did": {"m": string, "f": string, "n": string, "pl": string}, "whom": string}]}';
const listing = (items) => items.map((x, i) => `${i + 1}. ${x.title_ru ? `${x.title_ru}. ` : ''}${x.text_ru.replace(/\s+/g, ' ').slice(0, 420)}`).join('\n');

export const cutMessages = (items) => ({
  system:
    'Ты режешь новости для игры «Джекпот»: три барабана складывают абсурдный заголовок.\n' + RULES +
    `Образцы:\n${SAMPLES.map((s) => JSON.stringify(s)).join('\n')}\n` +
    'title — заголовок новости по-русски, до 90 знаков, без мата. По одной карточке на каждый номер.\n' +
    `Верни строгий JSON: ${SHAPE}`,
  user: listing(items),
});

export const checkMessages = (items, cards) => ({
  system:
    'Ты — корректор игры «Джекпот». Даны новости и их карточки.\n' + RULES +
    'Для каждой карточки сначала заполни три пробы, буквально подставив куски:\n' +
    '- p1: «Все увидели <whom>». Звучит не по-русски («увидели пакетом», «увидели бункера») — whom исправить;\n' +
    '- p2: «Мэрия <did.f> соседскую корову». Звучит не по-русски («пришла с соседскую корову») — did исправить: убрать предлог или взять другой глагол;\n' +
    '- p3: кто в новости на самом деле это сделал и с кем. Не совпадает с who и whom — карточку переделать.\n' +
    'Потом верни карточку: хорошую — слово в слово, плохую — исправленную. Одно и то же слово не может стоять и в did, и в whom.\n' +
    'Верни строгий JSON со всеми карточками: {"cards": [{"n": номер, "p1": string, "p2": string, "p3": string, "title": string, "who": {"text": string, "g": string}, "did": {"m": string, "f": string, "n": string, "pl": string}, "whom": string}]}',
  user: `НОВОСТИ:\n${listing(items)}\n\nКАРТОЧКИ:\n${JSON.stringify(cards)}`,
});

const PRONOUN = /(^|\s)(он|она|оно|они|его|её|их|него|неё|них|себя|себе|свой|свою|своего|свои|своих)(?=\s|$)/i;

// Что не так с карточкой; null — годится.
export function cardProblem(c) {
  if (!c?.who?.text || !FORMS.includes(c.who.g)) return 'нет «кто» или его рода';
  const did = FORMS.map((f) => c.did?.[f]);
  if (did.some((x) => typeof x !== 'string' || !x.trim())) return 'глагол не во всех формах';
  if (typeof c.whom !== 'string' || !c.whom.trim()) return 'нет «кого, что»';
  const pieces = [c.who.text, ...did, c.whom];
  if (pieces.some((p) => p.length > 46)) return 'кусок длиннее 46 знаков';
  if (pieces.some((p) => /[~[\]<>{}\n]|[.!?…]$/.test(p))) return 'лишние знаки в куске';
  if (pieces.some((p) => PRONOUN.test(p))) return 'местоимение в куске';
  // «пришёл с», «из-за», «ради» требуют не винительного падежа — чужой кусок не подойдёт.
  if (/(^|\s)(с|со|из|из-за|от|до|у|к|ко|о|об|обо|для|ради|после|без|при|над|перед|между|против|вокруг|около|среди|возле|мимо|вместо|кроме|честь|насчёт|благодаря)$/i.test(c.did.m)) return `предлог в конце «${c.did.m}» требует не винительного падежа`;
  const past = { f: /(ла|лась)$/, n: /(ло|лось)$/, pl: /(ли|лись)$/ };
  for (const [f, re] of Object.entries(past)) if (!c.did[f].split(/[\s,]+/).some((w) => re.test(w))) return `«${c.did[f]}» — не прошедшее время`;
  if (/^(что|чтобы|как|с|со|от|до|из|из-за|к|у|для|о|об|при|на|в|за|по)\s/i.test(c.whom)) return `«${c.whom}» — не «кого, что»`;
  if (/^\S+(ым|им|ыми|ими)\s|^\S+(ой|ей)\s\S+[иыею](\s|$)/i.test(c.whom)) return `«${c.whom}» — не винительный падеж`;
  const stem = (w) => w.toLowerCase().slice(0, 5);
  const used = new Set(c.did.m.split(/[\s,]+/).filter((w) => w.length > 4).map(stem));
  if (c.whom.split(/\s+/).some((w) => w.length > 4 && used.has(stem(w)))) return 'одно и то же слово в «что сделал» и «кого, что»';
  if (postMat(String(c.title || ''), pieces.join(' ')).length) return 'мат в куске';
  return null;
}

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
const clean = (c) => ({
  title: tidy(c?.title),
  who: { text: tidy(c?.who?.text), g: c?.who?.g },
  did: Object.fromEntries(FORMS.map((f) => [f, tidy(c?.did?.[f])])),
  whom: tidy(c?.whom),
});
const byNumber = (r, n) => {
  const list = Array.isArray(r?.cards) ? r.cards : [];
  const c = list.find((x) => Number(x?.n) === n);
  return c ? clean(c) : null;
};

// Режет пачку. На месте новости — карточка или null, если не вышло.
export async function cutChunk(items) {
  const first = await chatJson(cutMessages(items), FAST);
  const draft = items.map((_, i) => ({ n: i + 1, ...(byNumber(first, i + 1) || {}) }));
  const second = await chatJson(checkMessages(items, draft), FAST);
  const out = [];
  for (const [i, x] of items.entries()) {
    let c = byNumber(second, i + 1) || clean(draft[i]);
    const problem = cardProblem(c);
    if (problem) {
      // Ещё одна попытка — отдельно и с указанием, что не так.
      const msgs = cutMessages([x]);
      const again = await chatJson({ ...msgs, user: `${msgs.user}\n\nПрошлая карточка не годится: ${problem}. Вот она: ${JSON.stringify(c)}\nСделай другую.` }, FAST);
      c = byNumber(again, 1) || clean(again?.cards?.[0]);
    }
    const left = cardProblem(c);
    if (left) console.log(`не режется (${left}): ${(x.title_ru || x.text_ru).slice(0, 80)}`);
    out.push(left ? null : c);
  }
  return out;
}

// Завтра по Москве; после 23:00 — послезавтра: игра обновляет колоду раз в час.
export const startDay = (now = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now + 25 * 3600_000));

// Одинаковые куски получают один номер, как в самой игре.
function pieceId(list, piece) {
  const key = JSON.stringify(piece);
  const same = list.find(({ id, ...rest }) => JSON.stringify(rest) === key);
  if (same) return same.id;
  const id = list.reduce((m, p) => Math.max(m, p.id), FIRST_NUMBER - 1) + 1;
  list.push({ id, ...piece });
  return id;
}

export function addCard(deck, item, c, from) {
  const card = deck.news.reduce((m, n) => Math.max(m, n.card), FIRST_NUMBER - 1) + 1;
  deck.news.push({
    card,
    who: pieceId(deck.who, { text: c.who.text, g: c.who.g }),
    did: pieceId(deck.did, c.did),
    whom: pieceId(deck.whom, { text: c.whom }),
    title_ru: item.title_ru || c.title,
    text_ru: item.text_ru,
    title_original: item.title_original,
    score: item.score,
    source: item.source,
    date: item.date,
    url: item.url,
    from,
  });
  return card;
}

const COLS = 'id, original_url, title_original, title_rewritten, content_summary, absurdity_score, source_published_at, posted_at, source:sources(name)';
const toItem = (r, extra = {}) => ({
  id: String(r.id),
  title_ru: r.title_rewritten,
  text_ru: r.content_summary,
  title_original: r.title_original || r.title_rewritten,
  score: r.absurdity_score,
  source: r.source?.name || 'Источник',
  date: String(r.source_published_at || r.posted_at).slice(0, 10),
  url: r.original_url,
  ...extra,
});

async function loadItems(done, now) {
  const since = new Date(Math.max(Date.parse(FIRST_POST), now - DAYS * 864e5)).toISOString();
  const { data, error } = await db.from('news').select(COLS).eq('posted_to_telegram', true).gte('posted_at', since)
    .not('title_rewritten', 'is', null).not('content_summary', 'is', null).order('posted_at', { ascending: true }).limit(1000);
  if (error) throw error;
  const pairs = await loadPairs(db);
  const items = [];
  for (const r of data) {
    const pair = pairs[r.id];
    if (!pair) {
      items.push(toItem(r));
      continue;
    }
    // Рифма: абзац — новость. Заголовок у них общий, поэтому каждой даём свой.
    const [a, b] = r.content_summary.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    items.push(toItem(r, { title_ru: '', text_ru: a }));
    if (!b || done.has(String(pair.id))) continue;
    const { data: two, error: e } = await db.from('news').select(COLS).eq('id', pair.id).maybeSingle();
    if (e) throw e;
    if (two) items.push(toItem({ ...two, posted_at: r.posted_at }, { title_ru: '', text_ru: b }));
  }
  return items.filter((x) => !done.has(x.id) && /^https?:\/\//.test(x.url));
}

async function main(now = Date.now()) {
  const dir = process.env.DECK_DIR;
  if (!dir) throw new Error('Нет DECK_DIR — папки с колодой');
  const read = (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty);
  let deck = read('deck.json', null);
  let state = read('state.json', null);
  if (!deck || state?.version !== DECK_VERSION) {
    deck = { who: [], did: [], whom: [], news: [] };
    state = { version: DECK_VERSION, cut: {}, tries: {} };
  }
  const manual = JSON.parse(readFileSync(new URL('../db/jackpot-cuts.json', import.meta.url), 'utf8'));

  const done = new Set([...Object.keys(state.cut), ...Object.keys(state.tries).filter((id) => state.tries[id] >= MAX_TRIES)]);
  const all = await loadItems(done, now);
  if (!all.length) {
    console.log(`«Джекпот»: нового нет, свежих карточек ${deck.news.length}.`);
    return;
  }
  const from = startDay(now);
  let added = 0;
  let failed = 0;

  for (const x of all.filter((i) => manual[i.id])) {
    const { text_ru: text, ...c } = manual[x.id];
    state.cut[x.id] = addCard(deck, text ? { ...x, text_ru: text } : x, c, from);
    added++;
  }
  if (added) console.log(`«Джекпот»: ${added} карточек нарезаны вручную.`);

  const items = all.filter((x) => !manual[x.id]);
  const budget = await loadBudget(db, now);
  const wait = isPeak(now) || budget.left() <= 0;
  if (wait && items.length) console.log(`«Джекпот»: ждут ${items.length}, сейчас час двойной цены или дневной потолок расходов.`);
  for (let i = 0; !wait && i < items.length && budget.left() > 0; i += CHUNK) {
    const part = items.slice(i, i + CHUNK);
    let cards;
    try {
      cards = await cutChunk(part);
    } catch (e) {
      console.error(`«Джекпот»: пачка подождёт следующего запуска — ${e.message}`);
      break;
    }
    part.forEach((x, k) => {
      const c = cards[k];
      if (!c || !(x.title_ru || c.title)) {
        state.tries[x.id] = (state.tries[x.id] || 0) + 1;
        failed++;
        return;
      }
      state.cut[x.id] = addCard(deck, x, c, from);
      delete state.tries[x.id];
      added++;
      console.log(`КАРТОЧКА ${state.cut[x.id]}: ${c.who.text} | ${c.did[c.who.g]} | ${c.whom}`);
    });
  }

  if (!added && !failed) return;
  const write = (name, value) => writeFileSync(join(dir, name), `${JSON.stringify(value)}\n`);
  write('deck.json', deck);
  write('cards.json', deck.news.map(({ card, who, did, whom, from: f }) => ({ card, who, did, whom, from: f })));
  write('state.json', state);
  console.log(`«Джекпот»: добавлено ${added}, в игре с ${from}; всего свежих карточек ${deck.news.length}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((e) => {
      console.error('«Джекпот» не отработал:', e.message || e);
      process.exitCode = 1;
    })
    .finally(() => saveSpend(db).catch((e) => console.error(`Расход не записан: ${e.message}`)));
}
