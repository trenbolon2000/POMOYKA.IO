// Единый клиент Supabase. Ключи — только из окружения (.env / GitHub Secrets).
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { createClient } from '@supabase/supabase-js';

// Node даёт соединению четверть секунды и сдаётся: 28.12.2026 из-за этого дважды не ушли
// «Итоги дня» (Telegram отвечал чуть дольше). Ждём до 5 секунд. Действует на все запросы скрипта.
setDefaultAutoSelectFamilyAttemptTimeout(5000);

const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  throw new Error('Нет SUPABASE_URL / SUPABASE_SERVICE_KEY в окружении');
}

export const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false },
});
