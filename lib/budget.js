// Потолок расходов на DeepSeek (решение владельца, 24.12.2026: не больше евро в месяц).
//
// Каждый ответ модели приходит с точным числом токенов — складываем их цену в
// app_state (ключ llm_spend). Месячный потолок открывается по дням: к 10-му числу
// можно потратить 10/30. Дошли до края — отбор ждёт следующего дня, канал публикует
// то, что уже в очереди.

import { getState, setState } from './state.js';
import { MONTH_LIMIT_USD } from './config.js';

const KEY = 'llm_spend';
const DAY_BUFFER_USD = 0.03; // чтобы первый день месяца не начинался с нуля

// Цена за 1 млн токенов вне часов пик: вход мимо кэша, вход из кэша, ответ.
// https://api-docs.deepseek.com/quick_start/pricing (проверено 24.12.2026)
const PRICES = {
  'deepseek-flash': [0.15, 0.003, 0.6],
  'deepseek-v4-pro': [0.66, 0.022, 1.98],
};
const PRICE_UNKNOWN = PRICES['deepseek-v4-pro']; // лучше переоценить расход, чем недооценить

// Часы пик, цена вдвое выше: 01–04 и 06–10 UTC по будням.
export function isPeak(now = Date.now()) {
  const d = new Date(now);
  const h = d.getUTCHours();
  return d.getUTCDay() % 6 !== 0 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

let session = 0; // потрачено в этом запуске и ещё не записано

export const spentNow = () => session;

export function charge(model, usage, now = Date.now()) {
  const [miss, hit, out] = PRICES[model] || PRICE_UNKNOWN;
  const cached = usage?.prompt_cache_hit_tokens || 0;
  const usd = (((usage?.prompt_tokens || 0) - cached) * miss + cached * hit + (usage?.completion_tokens || 0) * out) / 1e6;
  session += usd * (isPeak(now) ? 2 : 1);
}

const month = (now) => new Date(now).toISOString().slice(0, 7);

// Сколько всего можно было потратить к этому дню. from — день, с которого считаем
// (в первый месяц — не с 1-го числа).
export function allowance(now, from = 1) {
  const d = new Date(now);
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return Math.min(MONTH_LIMIT_USD, (MONTH_LIMIT_USD * (d.getUTCDate() - from + 1)) / days + DAY_BUFFER_USD);
}

// База не ответила — ошибка летит наверх и запуск не тратит ничего.
export async function loadBudget(db, now = Date.now()) {
  const s = await getState(db, KEY);
  const cur = s?.month === month(now) ? s : { month: month(now), usd: 0, from: s ? 1 : new Date(now).getUTCDate() };
  return { ...cur, set: (usd) => (cur.usd = usd), left: () => allowance(now, cur.from) - cur.usd - session };
}

export async function saveSpend(db, now = Date.now()) {
  const add = session;
  if (!add) return null;
  const { month: m, usd, from } = await loadBudget(db, now);
  await setState(db, KEY, { month: m, usd: usd + add, from });
  session -= add;
  return usd + add;
}
