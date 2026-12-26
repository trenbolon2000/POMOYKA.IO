// «Джекпот»: новости канала попадают в колоду игры (@PomoykaJackpotbot).
//
// Игра складывает заголовок из трёх кусков: кто — что сделал — кого или что. Режет новости
// Claude, примерно раз в месяц, по просьбе владельца (решение 26.12.2026: DeepSeek на пробе
// путал падежи и кто кого). Модель здесь не зовём, шаг ничего не стоит.
//
// 1. Каждая вышедшая новость ложится в очередь waiting.json: одиночная, «Абсурд власти», а
//    рифма («Обмен опытом») — как две. Текст — как вышел в канале.
// 2. Claude дописывает карточки в db/jackpot-cuts.json, ключ — id новости из очереди.
// 3. Ближайший запуск переносит новость из очереди в колоду. В игру карточка входит со
//    следующего дня по Москве. Всё лежит в ветке jackpot, её раз в час читает сервер игры.
//
// Карточку нельзя удалить или перенумеровать: по номерам живут ссылки игроков и их покупки.
// Слова править можно всегда — в том же db/jackpot-cuts.json, номера при этом остаются.
// Первые 116 карточек (новости по 9 ноября 2026) вшиты в саму игру.
//
// Запуск: DECK_DIR=папка_ветки node --env-file=.env scripts/jackpot.js

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db } from '../lib/db.js';
import { postMat } from '../lib/mat.js';
import { loadPairs } from '../lib/rhyme.js';

const DAYS = 45; // насколько старые посты смотрим; в очередь новость попадает сразу после выхода
const FIRST_POST = '2026-11-10T00:00:00Z'; // всё, что раньше, уже вшито в игру
const FIRST_NUMBER = 1001; // номера вшитых карточек и кусков — до 120
const FORMS = ['m', 'f', 'n', 'pl'];

const PRONOUN = /(^|\s)(он|она|оно|они|его|её|их|него|неё|них|себя|себе|свой|свою|своего|свои|своих)(?=\s|$)/i;

// Что не так с карточкой; null — годится. Подсказка тому, кто режет: кривая в игру не идёт.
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
  if (/^(двое|трое|четверо)\s/i.test(c.whom)) return `«${c.whom}» — именительный падеж, нужен винительный`;
  const past = { f: /(ла|лась)$/, n: /(ло|лось)$/, pl: /(ли|лись)$/ };
  for (const [f, re] of Object.entries(past)) if (!c.did[f].split(/[\s,]+/).some((w) => re.test(w))) return `«${c.did[f]}» — не прошедшее время`;
  if (/^(что|чтобы|как|с|со|от|до|из|из-за|к|у|для|о|об|при|на|в|за|по)\s/i.test(c.whom)) return `«${c.whom}» — не «кого, что»`;
  if (/^\S+(ым|им|ыми|ими)\s|^\S+(ой|ей)\s\S+[иыеюя](\s|$)/i.test(c.whom)) return `«${c.whom}» — не винительный падеж`;
  const stem = (w) => w.toLowerCase().slice(0, 5);
  const used = new Set(c.did.m.split(/[\s,]+/).filter((w) => w.length > 4).map(stem));
  if (c.whom.split(/\s+/).some((w) => w.length > 4 && used.has(stem(w)))) return 'одно и то же слово в «что сделал» и «кого, что»';
  if (postMat(String(c.title || ''), pieces.join(' ')).length) return 'мат в куске';
  return null;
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

// Слова на вышедшей карточке меняем на месте, номера не трогаем. Кусок, который делят
// две карточки, не меняем: поехала бы вторая.
export function editCard(deck, number, c) {
  const n = deck.news.find((x) => x.card === number);
  if (!n) return false;
  let changed = false;
  for (const [role, piece] of [['who', { text: c.who.text, g: c.who.g }], ['did', c.did], ['whom', { text: c.whom }]]) {
    const i = deck[role].findIndex((p) => p.id === n[role]);
    const { id, ...now } = deck[role][i];
    if (JSON.stringify(now) === JSON.stringify(piece)) continue;
    if (deck.news.some((x) => x !== n && x[role] === id)) {
      console.log(`карточка ${number}: кусок «${now.text || now.m}» общий с другой карточкой, не меняю`);
      continue;
    }
    deck[role][i] = { id, ...piece };
    changed = true;
  }
  if (c.text_ru && n.text_ru !== c.text_ru) {
    n.text_ru = c.text_ru;
    changed = true;
  }
  return changed;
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

// Вышедшие новости, которых нет ни в колоде, ни в очереди.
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
  const deck = read('deck.json', { who: [], did: [], whom: [], news: [] });
  const { cut } = read('state.json', { cut: {} });
  if (deck.news.length !== Object.keys(cut).length) throw new Error('колода и список нарезанного не сходятся — ничего не трогаю');
  let waiting = read('waiting.json', []);
  const cuts = JSON.parse(readFileSync(new URL('../db/jackpot-cuts.json', import.meta.url), 'utf8'));
  for (const [id, c] of Object.entries(cuts)) {
    const problem = cardProblem(c);
    if (!problem) continue;
    console.error(`«Джекпот»: карточка ${id} не годится — ${problem}`);
    delete cuts[id];
  }

  let edited = 0;
  for (const [id, c] of Object.entries(cuts)) if (cut[id] && editCard(deck, cut[id], c)) edited++;

  const fresh = await loadItems(new Set([...Object.keys(cut), ...waiting.map((x) => x.id)]), now);
  waiting.push(...fresh);

  const from = startDay(now);
  let added = 0;
  for (const x of waiting.filter((i) => cuts[i.id])) {
    const { text_ru: text, ...c } = cuts[x.id];
    cut[x.id] = addCard(deck, text ? { ...x, text_ru: text } : x, c, from);
    added++;
  }
  waiting = waiting.filter((x) => !cut[x.id]);

  console.log(`«Джекпот»: карточек ${deck.news.length} (новых ${added}, исправлено ${edited}), ждут нарезки ${waiting.length}.`);
  if (!added && !edited && !fresh.length) return;
  const write = (name, value, space) => writeFileSync(join(dir, name), `${JSON.stringify(value, null, space)}\n`);
  write('deck.json', deck);
  write('cards.json', deck.news.map(({ card, who, did, whom, from: f }) => ({ card, who, did, whom, from: f })));
  write('state.json', { cut });
  write('waiting.json', waiting, 1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('«Джекпот» не отработал:', e.message || e);
    process.exit(1);
  });
}
