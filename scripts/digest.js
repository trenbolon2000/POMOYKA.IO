// Шаг 5. Дайджест дня: один пост-подборка поверх уже опубликованного за сутки.
// БЕЗ вызова LLM — чистое форматирование записей из БД (docs/tz-codex.md §10).
//
// Отбор: топ по absurdity_score среди записей, вышедших после прошлых «Итогов дня» —
// так ни одна новость не попадает в них дважды. Новость всего одна — «Итоги» не выходят,
// она ждёт завтрашних (решение владельца, 30.12.2026).
// Формат: список «переписанный заголовок + ссылка на пост в самом канале».
// Картинка: тот же рендер, фиксированный текст «Итоги дня» (в подписи его нет).
//
// Запуск: node --env-file=.env scripts/digest.js
// Когда: в первом запуске конвейера внутри DIGEST_WINDOW_UTC (lib/config.js),
// не чаще раза в MIN_HOURS_BETWEEN часов. Запасной workflow
// digest.yml делает то же самое, если конвейер в этот вечер не запустился.

import { pathToFileURL } from 'node:url';
import { db } from '../lib/db.js';
import { renderCard } from '../lib/card.js';
import { sendPhoto, CAPTION_LIMIT } from '../lib/telegram.js';
import { getState, setState } from '../lib/state.js';
import { DIGEST_WINDOW_UTC } from '../lib/config.js';

const TOP_N = 7;
const MIN_ITEMS = 2;
const WINDOW_HOURS = 48; // дальше не заглядываем: вчерашняя одинокая новость ещё попадёт, старая — нет
const TITLE_MAX = 140; // обрезка одной строки списка
// Дайджест запускают и внешний будильник (точно в 17:47 UTC), и запасное
// расписание GitHub (опаздывает на часы). Второй дайджест за сутки не нужен:
// если прошлый ушёл меньше MIN_HOURS_BETWEEN часов назад — пропускаем.
const MIN_HOURS_BETWEEN = 20;
const LAST_KEY = 'digest_last';

// Кнопка под дайджестом — вход в игру «Джекпот» (мини-приложение @PomoykaJackpotbot).
const JACKPOT_BUTTON = {
  inline_keyboard: [[{ text: '🎰 Крутить Джекпот', url: 'https://t.me/PomoykaJackpotbot?startapp' }]],
};

const { TELEGRAM_CHANNEL_ID, TELEGRAM_CHANNEL_USERNAME } = process.env;
if (!TELEGRAM_CHANNEL_ID || !TELEGRAM_CHANNEL_USERNAME) {
  throw new Error('Нужны TELEGRAM_CHANNEL_ID и TELEGRAM_CHANNEL_USERNAME в окружении');
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const dateRu = (d) =>
  d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });

// Подпись — сразу список: строка «Итоги дня» уже напечатана на карточке.
export function buildCaption(rows) {
  const lines = rows.map((r, i) => {
    const link = `https://t.me/${TELEGRAM_CHANNEL_USERNAME}/${r.telegram_message_id}`;
    return `${i + 1}. ${clip(r.title_rewritten, TITLE_MAX)}\n${link}`;
  });
  let caption = lines.join('\n\n');
  // На всякий случай ужимаем до лимита, отбрасывая последние позиции.
  while (caption.length > CAPTION_LIMIT && lines.length > 1) {
    lines.pop();
    caption = lines.join('\n\n');
  }
  return caption;
}

// Сейчас окно «Итогов дня» (DIGEST_WINDOW_UTC)?
const minutesOf = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
function inDigestWindow(now = new Date()) {
  const t = now.getUTCHours() * 60 + now.getUTCMinutes();
  const [from, to] = DIGEST_WINDOW_UTC.map(minutesOf);
  return t >= from && t < to;
}

async function main() {
  // Вне окна — молча пропускаем (конвейер вызывает дайджест в каждом запуске).
  // DIGEST_FORCE=1 — отправить сейчас, вне окна (ручной запуск).
  if (!inDigestWindow() && process.env.DIGEST_FORCE !== '1') {
    console.log(`«Итоги дня»: не время (окно ${DIGEST_WINDOW_UTC.join('–')} UTC = 20:45–23:00 МСК).`);
    return;
  }

  const last = await getState(db, LAST_KEY);
  const hoursAgo = last?.at ? (Date.now() - Date.parse(last.at)) / 3600_000 : Infinity;
  if (hoursAgo < MIN_HOURS_BETWEEN) {
    console.log(`Дайджест уже ушёл ${hoursAgo.toFixed(1)} ч назад (msg ${last.message_id}) — второй за сутки не шлём.`);
    return;
  }

  const now = new Date();
  const since = new Date(Math.max(Date.parse(last?.at) || 0, now.getTime() - WINDOW_HOURS * 3600_000)).toISOString();

  const { data: rows, error } = await db
    .from('news')
    .select('title_rewritten, telegram_message_id, absurdity_score, posted_at')
    .eq('posted_to_telegram', true)
    .not('telegram_message_id', 'is', null)
    .gte('posted_at', since)
    .order('absurdity_score', { ascending: false })
    .limit(TOP_N);
  if (error) throw error;

  if (rows.length < MIN_ITEMS) {
    console.log(`Новых записей после прошлых «Итогов дня»: ${rows.length}, нужно от ${MIN_ITEMS} — не отправляем.`);
    return;
  }

  const caption = buildCaption(rows);
  const png = renderCard({ title: 'Итоги дня', source: dateRu(now) });
  const result = await sendPhoto(TELEGRAM_CHANNEL_ID, png, caption, undefined, JACKPOT_BUTTON);

  console.log(`Дайджест отправлен: msg ${result.message_id}, позиций ${rows.length}`);
  // Время выборки, а не отправки: вышедшее между ними попадёт в следующие «Итоги».
  await setState(db, LAST_KEY, { at: now.toISOString(), message_id: result.message_id });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('Фатальная ошибка:', e);
    process.exit(1);
  });
}
