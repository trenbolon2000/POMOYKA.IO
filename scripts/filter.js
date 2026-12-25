// Шаг 3. Двухэтапная LLM-обработка необработанных записей news.
//
//   Этап 0 (копеечный): по одним заголовкам, пачками по 40, отсеиваем то, где точно
//                      ничего нелепого. Раздумья выключены.
//   Этап 1 (дешёвый; раздумья — только для прошедших быструю оценку): заголовок + выжимка из RSS -> is_absurd, score 1-10, safety_flag.
//                      Ленты рубрики «Абсурд власти» сюда не попадают (scripts/power.js).
//   Этап 2 (рерайт):   только для прошедших порог. Сначала сверка дублей
//                      (lib/dedup.js): та же история за неделю уже опубликована
//                      или в очереди — рерайт не делаем. Иначе догружаем полный
//                      текст статьи (article-extractor) и переписываем на русском.
//
// Запуск:  node --env-file=.env scripts/filter.js [сколько_записей]
//          (без аргумента — BATCH_DEFAULT; для теста Шага 3: `... filter.js 200`)
//
// Отказоустойчивость (§8):
//   - ошибка LLM НЕ помечает запись обработанной — она подхватится следующим
//     запуском;
//   - запуск, где не удалось обработать ни одной записи, увеличивает счётчик
//     llm_fail_streak; на 3-м подряд — личное сообщение владельцу в Telegram.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { extract } from '@extractus/article-extractor';
import { db } from '../lib/db.js';
import { isSatire } from '../lib/blacklist.js';
import { chatJson, FAST, LlmAuthError, LlmError } from '../lib/llm.js';
import { isPeak, loadBudget, saveSpend } from '../lib/budget.js';
import { findSameStory, loadRecentStories, toStory } from '../lib/dedup.js';
import { notifyOwner } from '../lib/telegram.js';
import { powerSourceIds, idList } from '../lib/power.js';
import { postMat } from '../lib/mat.js';
import { proofread } from '../lib/proof.js';
import { NO_TEXT_MIN_SCORE, SOLO_MIN_SCORE } from '../lib/config.js';
import { sideOf, loadStock } from '../lib/rhyme.js';

const BATCH_DEFAULT = 200; // заголовков за запуск
const GATE_CHUNK = 40; // заголовков в одном запросе
const SAVE_EVERY = 10; // как часто записывать расход
export const REWRITE_THRESHOLD = 5; // порог рерайта и публикации
const FAIL_STREAK_ALERT = 3; // §8
const ALERT_EVERY = 24; // повторное сообщение — раз в 24 запуска (12 часов)
const ARTICLE_TIMEOUT_MS = 15_000;
const ARTICLE_MAX_CHARS = 4000;

// Раздел «Абсурд систем» видит только оценка лент SYS-*: так он проверен. Остальные
// ленты, рерайт и рубрика работают по остальному тексту файла.
const EDITOR_FILE = readFileSync(new URL('../prompts/editor.md', import.meta.url), 'utf8').trim();
const SYSTEMS_RE = /\n### Абсурд систем[\s\S]*?(?=\n#{1,3} |$)/;
export const SYSTEMS_PROMPT = (EDITOR_FILE.match(SYSTEMS_RE)?.[0] || '').trim();
export const EDITOR_PROMPT = EDITOR_FILE.replace(SYSTEMS_RE, '').trim();
if (EDITOR_PROMPT.length < 40) {
  throw new Error('prompts/editor.md пуст — это Шаг 0, его заполняет владелец');
}

const host = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const clampScore = (v) => Math.min(10, Math.max(0, Number(v) || 0));

// Полный текст статьи для этапа 2. Тянем только для прошедших порог (~единицы за
// прогон). Ошибка/пейволл/таймаут -> null: рерайт по выжимке из RSS, но только при
// оценке от NO_TEXT_MIN_SCORE (lib/config.js).
export async function fetchArticleText(url) {
  try {
    const timeout = new Promise((_, rej) =>
      setTimeout(() => rej(new Error('timeout')), ARTICLE_TIMEOUT_MS),
    );
    const art = await Promise.race([extract(url), timeout]);
    const text = String(art?.content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z#0-9]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Нечитаемые символы (страница не в UTF-8) — такой текст модели не даём.
    if (text.includes('�')) return null;
    return text.length > 120 ? text.slice(0, ARTICLE_MAX_CHARS) : null;
  } catch {
    return null;
  }
}

// --- app_state: счётчик подряд неудачных LLM-этапов ---
async function getState(key) {
  const { data } = await db.from('app_state').select('value').eq('key', key).maybeSingle();
  return data?.value;
}
async function setState(key, value) {
  await db.from('app_state').upsert({ key, value, updated_at: new Date().toISOString() });
}

// --- LLM-этапы ---
export const gateMessages = (titles) => ({
  system:
    'Ниже заголовки новостей. Отбери те, за которыми МОЖЕТ стоять настоящая нелепость:\n' +
    '- абсурд правил: штраф за доброе дело, живого записали в мёртвые, требуют справку, которой не бывает, ' +
    'суд или мэрия по инструкции пришли к бреду;\n' +
    '- странное происшествие, дикая выходка, животное не на своём месте, курьёзный рекорд;\n' +
    '- нелепый поступок знаменитости.\n' +
    'НЕ бери: обычную политику, войну, погоду, цены, аварии, преступления, спорт, назначения, советы, рекламу, ' +
    'разводы и наряды звёзд без нелепости. Заголовок бывает скучным, а история — смешной: если намёк на нелепость ' +
    'есть, бери. Верни строгий JSON: {"take": [номера]}. Нечего брать — пустой список.',
  user: titles.map((t, i) => `${i + 1}. ${t}`).join('\n'),
  temperature: 0,
});

// Грубый отбор. Отсеянным ставим оценку 1, чтобы больше к ним не возвращаться.
// Пачка не удалась — её записи ждут следующего запуска.
async function gate(rows) {
  const taken = [];
  for (let i = 0; i < rows.length; i += GATE_CHUNK) {
    const part = rows.slice(i, i + GATE_CHUNK);
    const r = await chatJson(gateMessages(part.map((x) => (x.title_original || '').slice(0, 200))), FAST);
    if (!Array.isArray(r.take)) throw new LlmError('отбор по заголовкам: нет списка');
    const take = new Set(r.take.map(Number));
    const skip = part.filter((_, k) => !take.has(k + 1)).map((x) => x.id);
    if (skip.length) {
      const { error } = await db.from('news').update({ absurdity_score: 1, safety_flag: false }).in('id', skip);
      if (error) throw error;
    }
    taken.push(...part.filter((_, k) => take.has(k + 1)));
  }
  return taken;
}

export function stage1Messages({ title, excerpt, src, systems = false }) {
  return {
    system:
      'Ты — редактор Telegram-канала подлинных абсурдных новостей. Ниже рабочие ' +
      'материалы редактора (якоря оценки и примеры стиля).\n\n' +
      EDITOR_PROMPT +
      (systems ? `\n\n${SYSTEMS_PROMPT}` : '') +
      '\n\nОцени новость по ЗАГОЛОВКУ и НАЧАЛУ ТЕКСТА:\n' +
      '- score: насколько это абсурдный курьёз, число 1-10 (ориентир — якоря выше);\n' +
      '- is_absurd: true, если это подлинный курьёз, а не обычная новость;\n' +
      '- safety_flag: true, если это криминал, политика, реальная трагедия или ' +
      'насилие — даже если звучит дико.\n' +
      // Что считать политикой в светской хронике СНГ (без этой строки 2 из 10
      // политических записей «Сплетника» и соседей проскакивали мимо флага).
      '  Политика — это в том числе война России с Украиной и армия, мобилизация, санкции, ' +
      'эмиграция и «уехавшие», иноагенты и «нежелательные», отмены концертов, запреты и суды ' +
      'по политическим причинам, высказывания о власти — даже в светской хронике.\n' +
      'ВАЖНО: если событие описано как случившееся давно (несколько месяцев назад ' +
      'и раньше) или это подборка/ретроспектива старых историй — is_absurd=false, ' +
      'score низкий. Нам нужны только свежие новости.\n' +
      'Ничего не переписывай. Верни строгий JSON: ' +
      '{"is_absurd": boolean, "score": number, "safety_flag": boolean}',
    user: `ЗАГОЛОВОК: ${title}\nНАЧАЛО ТЕКСТА: ${excerpt || '(нет)'}\nИСТОЧНИК: ${src}`,
    // Оценка должна быть одной и той же при повторе: температура 0 только здесь,
    // рерайт (этап 2) пишет с обычной температурой.
    temperature: 0,
  };
}

// Голос без мата — и в новостях, и в «Абсурде власти» (scripts/power.js).
// Проверено на 20 постах 11.12.2026 (ветка trial-nomat).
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

// Правило для текстов, где есть названные живые люди (для всех лент). Грубость,
// приклеенная к человеку, — повод для иска об оскорблении; пересказанное
// обвинение — для иска о клевете, даже с оговоркой «по словам».
export const PEOPLE_RULE =
  'ПРАВИЛО ДЛЯ ЖИВЫХ ЛЮДЕЙ. Оценки, ярлыки и грубые слова — только про ситуацию, ' +
  'событие или их итог; никогда — про названного живого человека, его внешность, ' +
  'тело, семью или работу. Слух ' +
  'оставляй слухом: «по словам», «якобы», «как пишет …» — не превращай чужое ' +
  'заявление в факт. Обвинения в преступлениях против названных людей не ' +
  'пересказывай вовсе — ни как факт, ни со словами «по словам», «якобы», «есть ' +
  'версия»: эту часть истории опусти.';

// Замечания владельца к текстам (24.12.2026).
export const DIRECT_RULE =
  'Ключевую деталь называй прямо, без эвфемизмов: шутка про размер члена — это «размер ' +
  'члена», а не «мужское достоинство» и не «анатомия». Самую нелепую деталь ставь ' +
  'последней. Не заканчивай юридическим хвостом («решение обжалуют», «проводится ' +
  'проверка»). Если штраф или решение потом отменили — скажи об этом. Возраст — словами: ' +
  '«37-летний лондонец», никогда «Имя, 37». Сроки и возраст не вычисляй сам: бери только ' +
  'те, что прямо названы в тексте.';

export function stage2Messages({ title, excerpt, src }) {
  return {
    system:
      'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора ' +
      '(якоря оценки и примеры авторского стиля). Перенеси авторский стиль из ' +
      'примеров.\n\n' +
      EDITOR_PROMPT +
      '\n\nПо исходной новости сделай:\n' +
      '- rewritten_title_ru: хлёсткий заголовок на русском (без мата), до 80 знаков;\n' +
      '- summary_ru: РОВНО один абзац, максимум 3 предложения, до 350 знаков. ' +
      'Компактный текст всегда лучше развёрнутого. Только суть — второстепенные ' +
      'детали, лишние даты и цифры отбрось, даже если они есть в источнике.\n' +
      `${NOMAT_RULE}\n` +
      'СТРОГО: не добавляй фактов, цифр, цитат и деталей, которых нет в исходном ' +
      'тексте. Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}' +
      `\n\n${PEOPLE_RULE}\n\n${DIRECT_RULE}`,
    user: `ЗАГОЛОВОК: ${title}\nТЕКСТ: ${excerpt || '(нет)'}\nИСТОЧНИК: ${src}`,
  };
}

// Что не так с рерайтом: мат, его заменители (lib/mat.js) или длина; null — всё в порядке.
// limits — предел длины: у рубрики «Абсурд власти» прежний, у новостей короче.
const NEWS_LIMITS = { chars: 420, sentences: 4, ask: 'максимум 3 предложения, до 350 знаков', age: true };
export function violatesRules(summary, title = '', limits = { chars: 550, sentences: 5, ask: 'один абзац до 4 предложений' }) {
  const s = summary || '';
  const bad = postMat(title, s);
  if (bad.length) return `есть мат или заменитель мата: ${bad.map((b) => `«${b.word}»`).join(', ')}`;
  const sentences = s.split(/[.!?]+(\s|$)/).filter((x) => x && x.trim().length > 3).length;
  if (s.length > limits.chars || sentences > limits.sentences) return `слишком длинно, нужен ${limits.ask}`;
  const age = limits.age && `${title} ${s}`.match(/\p{Lu}\p{Ll}+, \d{2}(?=[,.])/u);
  if (age) return `возраст записан как «${age[0]}», нужно «${age[0].slice(-2)}-летний»`;
  return null;
}

// Рерайт одной новости: первая попытка и, если правило нарушено, вторая с указанием,
// что не так. mat — что осталось после второй: такой текст в очередь не идёт.
// Слишком длинный — идёт, как и раньше.
export async function rewriteStory(input) {
  const msgs = stage2Messages(input);
  let s2 = await chatJson(msgs);
  let problem = violatesRules(s2.summary_ru, s2.rewritten_title_ru, NEWS_LIMITS);
  const retried = Boolean(problem);
  if (problem) {
    s2 = await chatJson({
      system: msgs.system,
      user:
        `${msgs.user}\n\nТвой предыдущий вариант нарушил правило: ${problem}.\n` +
        `Прежний заголовок: «${s2.rewritten_title_ru}»\nПрежний текст: «${s2.summary_ru}»\n` +
        'Перепиши: без мата и без заменителей мата, один абзац, максимум 3 предложения, до 350 знаков. Тот же JSON.',
    });
    problem = violatesRules(s2.summary_ru, s2.rewritten_title_ru, NEWS_LIMITS);
  }
  const title = String(s2.rewritten_title_ru || '').trim();
  const summary = String(s2.summary_ru || '').trim();
  return { title, summary, retried, problem, mat: postMat(title, summary) };
}

// Суть одной фразой — по ней scripts/rhyme.js ищет пару.
const essenceMessages = ({ title, text }) => ({
  system:
    'Перескажи новость ОДНИМ предложением по-русски: место, что сделал человек, в чём ' +
    'нелепость. Не больше 200 знаков, без имён частных людей. Только факты из текста. ' +
    'Верни строгий JSON: {"t": string}',
  user: `${title}\n${text}`,
});

// Вычитка одиночного поста (lib/proof.js). Рифмы ею не проверяем: на двух статьях
// сразу она ошибается (проба 24.12.2026). Сбой модели посту не мешает; кончились
// деньги — ошибка летит дальше, запись дождётся следующего запуска.
async function checkText({ title, summary }, source) {
  const rule = (t, s) => (postMat(t, s).length ? 'мат' : s.length > summary.length + 60 ? 'стало длиннее' : null);
  try {
    return await proofread({ title, summary, source }, { rule });
  } catch (e) {
    if (e instanceof LlmAuthError) throw e;
    console.error(`Вычитка не удалась, текст идёт как есть: ${e.message}`);
    return { ok: true, title, summary, problems: [] };
  }
}

// recent — опубликованное и очередь за неделю (lib/dedup.js); null — дедуп выключен.
async function processRow(row, recent, stock) {
  const src = `${host(row.original_url)}${row.source?.name ? ` (${row.source.name})` : ''}`;

  // Сатирический домен — отсекаем в коде, без LLM. score 0 = не опубликуется.
  if (isSatire(row.original_url)) {
    await db.from('news').update({ absurdity_score: 0, safety_flag: false }).eq('id', row.id);
    return { kind: 'satire' };
  }

  const input = { title: row.title_original || '', excerpt: row.content_original || '', src };

  const side = sideOf(row.source?.region); // «СНГ» / «Запад» у лент «абсурда систем», иначе null

  // Сначала быстрая оценка без раздумий. Раздумья — две трети цены, поэтому включаем
  // их только для того, что быстрая оценка пропустила: решает вторая.
  const msgs = stage1Messages({ ...input, systems: Boolean(side) });
  const passes = (r) => !r.safety_flag && r.is_absurd && clampScore(r.score) >= REWRITE_THRESHOLD;
  let s1 = await chatJson(msgs, FAST);
  if (passes(s1)) s1 = await chatJson(msgs);
  const score = clampScore(s1.score);
  const safety = Boolean(s1.safety_flag);
  const patch = { absurdity_score: score, safety_flag: safety };

  let rewritten = false;
  let fullText = false;
  let dupOf = null;
  let mat = null;
  let passed = passes(s1);
  // Полный текст тянем до сверки дублей: в нём имена, ники и места, по которым
  // видно, тот же это случай или другой с похожим заголовком.
  const article = passed ? await fetchArticleText(row.original_url) : null;
  // Текста нет, а оценка невысокая — не берём: запись остаётся с оценкой, без рерайта.
  const hold = passed && side && score < SOLO_MIN_SCORE; // ждёт пару, одна не выходит
  const noText = passed && !article && (hold || score < NO_TEXT_MIN_SCORE);
  if (noText) passed = false;
  // Дубль: та же история уже опубликована или стоит в очереди — рерайт не делаем.
  // Запись остаётся с оценкой, но без рерайта, поэтому в канал не попадёт.
  const dup =
    passed && recent
      ? await findSameStory({ title: input.title, text: article || input.excerpt }, side ? [...recent, ...stock] : recent)
      : null;
  if (dup) dupOf = dup.story.title;

  let held = false;
  let proof = null; // что нашла вычитка
  let bad = false; // ошибки остались и после правок — в очередь не идёт
  if (passed && !dup && hold) {
    // В запас: суть лежит в content_summary, заголовка нет — поэтому ни очередь,
    // ни канал запись не видят, её видит только scripts/rhyme.js.
    const e = await chatJson(essenceMessages({ title: input.title, text: article }));
    patch.content_summary = String(e.t || '').trim() || null;
    held = Boolean(patch.content_summary);
  } else if (passed && !dup) {
    fullText = Boolean(article);
    const rw = await rewriteStory({ ...input, excerpt: article || input.excerpt });
    if (rw.mat.length) {
      // Мат остался и после второй попытки. Запись хранит оценку, но без рерайта
      // не попадёт ни в очередь, ни в канал.
      mat = rw.mat.map((m) => m.word).join(', ');
    } else {
      const pr = await checkText(rw, `${input.title}\n${article || input.excerpt}`);
      if (pr.problems.length) proof = pr.problems.map((p) => `«${p.phrase}» — ${p.why}`).join('; ');
      if (pr.ok) {
        patch.title_rewritten = pr.title || null;
        patch.content_summary = pr.summary || null;
      } else bad = true;
    }
    rewritten = Boolean(patch.title_rewritten && patch.content_summary);
  }

  const { error } = await db.from('news').update(patch).eq('id', row.id);
  if (error) throw new LlmError(`БД update: ${error.message}`);
  // Новая история встала в очередь — следующие записи этого прогона сверяются и с ней.
  if (rewritten && recent) recent.push(toStory({ ...row, ...patch }));
  if (held) stock.push(toStory({ ...row, ...patch }));
  return { kind: 'scored', score, safety, rewritten, fullText, dupOf, mat, noText, held, proof, bad };
}

// budget.usd — то, что уже в базе; после записи обновляем и его, иначе left() врёт.
async function saveSpendOnce(budget) {
  try {
    const total = await saveSpend(db);
    if (total !== null) budget.set(total);
  } catch (e) {
    console.error(`Расход не записан: ${e.message}`);
  }
}

async function main() {
  const batch = Number(process.argv[2]) || BATCH_DEFAULT;

  if (isPeak()) {
    console.log('Час двойной цены у DeepSeek — отбор подождёт.');
    return;
  }
  const budget = await loadBudget(db);
  console.log(`Потрачено за ${budget.month}: $${budget.usd.toFixed(3)}, сегодня можно ещё $${Math.max(0, budget.left()).toFixed(3)}`);
  if (budget.left() <= 0) {
    console.log('Дневной потолок расходов — отбор продолжится завтра.');
    return;
  }

  // Записи лент рубрики «Абсурд власти» основной отбор не трогает: политика не
  // попадает в общий поток, их раз в неделю разбирает scripts/power.js. Не
  // узнали, какие это ленты, — прогон не идёт (лучше пропустить, чем пустить
  // политику в канал).
  const powerIds = await powerSourceIds(db);
  let query = db
    .from('news')
    .select('id, original_url, title_original, content_original, source:sources(name, region)')
    .is('absurdity_score', null);
  if (powerIds.length) query = query.not('source_id', 'in', idList(powerIds));
  const { data: all, error } = await query.order('fetched_at', { ascending: true }).limit(batch);
  if (error) throw error;

  let authError = null;
  let gateError = null;
  let rows = [];
  try {
    rows = await gate(all);
  } catch (e) {
    if (e instanceof LlmAuthError) authError = e;
    else gateError = e;
    console.error(`ERR   отбор по заголовкам: ${e.message}`);
  }
  console.log(`Заголовков ${all.length} (лимит ${batch}), к обработке: ${rows.length}`);

  // Список для защиты от дублей. Не загрузился — прогон идёт без неё, а не падает.
  let recent = null;
  const stock = [];
  if (rows.length) {
    try {
      recent = await loadRecentStories(db);
      stock.push(...(await loadStock(db)).map(toStory));
      console.log(`Для сверки дублей: ${recent.length} историй за неделю, в запасе для рифм ${stock.length}\n`);
    } catch (e) {
      console.error(`Сверка дублей выключена на этот прогон: ${e.message}\n`);
    }
  }

  let ok = 0;
  let errs = 0;
  let satire = 0;
  let flagged = 0;
  let rewrites = 0;
  let dups = 0;
  let mats = 0;
  let bads = 0;
  let noTexts = 0;
  let helds = 0;
  let done = 0;

  for (const row of rows) {
    if (budget.left() <= 0) {
      console.log('Дневной потолок расходов — остальное завтра.');
      break;
    }
    if (++done % SAVE_EVERY === 0) await saveSpendOnce(budget);
    try {
      const r = await processRow(row, recent, stock);
      if (r.proof) console.log(`ВЫЧИТКА ${r.bad ? 'сняла' : 'поправила'}: ${r.proof.slice(0, 400)}`);
      ok++;
      if (r.kind === 'satire') {
        satire++;
        console.log(`SATIRE  ${row.title_original?.slice(0, 80)}`);
      } else if (r.dupOf) {
        dups++;
        console.log(`DUP ${String(r.score).padStart(2)} ${row.title_original?.slice(0, 70)}  ≈  ${r.dupOf.slice(0, 70)}`);
      } else if (r.noText) {
        noTexts++;
        console.log(`БЕЗ ТЕКСТА ${r.score} — не берём: ${row.title_original?.slice(0, 80)}`);
      } else if (r.held) {
        helds++;
        console.log(`ЖДЁТ РИФМУ ${r.score} ${row.title_original?.slice(0, 80)}`);
      } else if (r.bad) {
        bads++;
        console.log(`БРАК ${String(r.score).padStart(2)} ${row.title_original?.slice(0, 70)} — в очередь не идёт`);
      } else if (r.mat) {
        mats++;
        console.log(`МАТ ${String(r.score).padStart(2)} ${row.title_original?.slice(0, 70)} — в очередь не идёт: ${r.mat}`);
      } else {
        if (r.safety) flagged++;
        if (r.rewritten) rewrites++;
        const tag = r.safety ? 'FLAG' : String(r.score).padStart(2);
        const mark = r.rewritten ? (r.fullText ? ' ✍+текст' : ' ✍(RSS)') : '';
        console.log(`${tag}${mark} ${row.title_original?.slice(0, 80)}`);
      }
    } catch (e) {
      if (e instanceof LlmAuthError) {
        authError = e;
        break; // дальше долбить мёртвый ключ смысла нет
      }
      errs++;
      console.error(`ERR   ${e.message} — ${row.title_original?.slice(0, 60)}`);
    }
  }

  console.log(
    `\nОбработано ${ok} (рерайт ${rewrites}, дублей ${dups}, снято за мат ${mats}, снято вычиткой ${bads}, без текста ${noTexts}, ждут рифму ${helds}, safety_flag ${flagged}, сатира ${satire}), ` +
      `ошибок ${errs}${authError ? ', LLM auth/оплата: ' + authError.message : ''}`,
  );

  await saveSpendOnce(budget);

  // §8: учёт подряд неудачных запусков.
  const attempted = ok + errs + (authError || gateError ? 1 : 0);
  if (attempted > 0 && ok === 0) {
    const streak = (Number(await getState('llm_fail_streak')) || 0) + 1;
    await setState('llm_fail_streak', streak);
    console.error(`Неудачных LLM-запусков подряд: ${streak}`);
    if (streak >= FAIL_STREAK_ALERT && (streak - FAIL_STREAK_ALERT) % ALERT_EVERY === 0) {
      await notifyOwner(
        /HTTP 402/.test(authError?.message || '')
          ? '⚠️ Помойка: на счёте DeepSeek кончились деньги, новые посты не выходят. Напомню через 12 часов.'
          : `⚠️ Помойка: LLM-этап не отработал ${streak} запуска подряд. ` +
          `Проверь баланс и ключ (модель ${process.env.LLM_MODEL}). ` +
          `Последняя ошибка: ${authError?.message || 'нет успешных обработок'}`,
      );
    }
    process.exit(1);
  }
  if (ok > 0 || (all.length && !attempted)) await setState('llm_fail_streak', 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('Фатальная ошибка:', e);
    process.exit(1);
  });
}
