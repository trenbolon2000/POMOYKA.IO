// Тонкая обёртка над OpenAI-совместимым chat/completions эндпоинтом.
// Провайдер задаётся в .env (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL) —
// код не зависит от конкретного (OpenAI, DeepSeek, Claude-совместимый шлюз).

import { charge } from './budget.js';

const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL } = process.env;
const REQUEST_TIMEOUT_MS = 60_000;
// Долгие задачи (рифмы): та же модель, но ждём дольше.
export const LONG = { timeoutMs: 180_000 };
// Без раздумий: ответ короткий и дешёвый. Только для грубого отбора по заголовкам.
export const FAST = { extra: { thinking: { type: 'disabled' } } };
// Температура по умолчанию. Этап 1 (оценка) просит 0 — одна и та же новость
// получает одну и ту же оценку (без этого у порога оценки скакали: 5 → 3).
const DEFAULT_TEMPERATURE = 0.4;

// Ошибка оплаты/ключа: пайплайн НЕ должен помечать записи обработанными,
// после серии таких — алерт владельцу (§8).
export class LlmAuthError extends Error {}
// Прочие ошибки LLM (таймаут, 5xx, кривой JSON): запись остаётся необработанной,
// подхватится следующим запуском, но это не повод слать алерт.
export class LlmError extends Error {}

if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) {
  throw new Error('Нет LLM_BASE_URL / LLM_API_KEY / LLM_MODEL в окружении');
}

async function rawCall(messages, temperature, { model = LLM_MODEL, timeoutMs = REQUEST_TIMEOUT_MS, extra = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        response_format: { type: 'json_object' },
        ...extra,
      }),
    });
  } catch (e) {
    throw new LlmError(`сеть/таймаут: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 402 || res.status === 403) {
    throw new LlmAuthError(`HTTP ${res.status} (оплата/ключ)`);
  }
  if (!res.ok) {
    throw new LlmError(`HTTP ${res.status}`);
  }

  const data = await res.json();
  charge(model, data?.usage);
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new LlmError('пустой ответ модели');
  return content;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* fallthrough */
      }
    }
    return null;
  }
}

// Возвращает распарсенный JSON-объект. Одна повторная попытка при кривом JSON.
// Слово "json" в промпте обязательно для response_format некоторых провайдеров.
// temperature — необязательно; без неё DEFAULT_TEMPERATURE. engine — LONG или FAST.
export async function chatJson({ system, user, temperature = DEFAULT_TEMPERATURE }, engine) {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  let content = await rawCall(messages, temperature, engine);
  let parsed = parseJson(content);
  if (parsed) return parsed;

  messages.push({ role: 'assistant', content });
  messages.push({ role: 'user', content: 'Верни ТОЛЬКО валидный JSON-объект, без пояснений и markdown.' });
  content = await rawCall(messages, temperature, engine);
  parsed = parseJson(content);
  if (parsed) return parsed;

  throw new LlmError('модель не вернула валидный JSON после повтора');
}
