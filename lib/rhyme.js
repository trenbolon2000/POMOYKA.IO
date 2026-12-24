// Рифма «СНГ — Запад» — общее для filter.js, post.js и scripts/rhyme.js.
//
// Запас — это записи news лент SYS-* с оценкой 5–7: суть одной фразой лежит в
// content_summary, а title_rewritten пуст, поэтому обычная очередь их не видит.
// Готовые пары — в app_state, ключ rhymes: { pairs: { id записи: вторая новость } }.

import { getState } from './state.js';
import { RHYME_WAIT_DAYS } from './config.js';

export const RHYME_KEY = 'rhymes';
// Плашка на карточке: название и рукопожатие выбрал владелец, 24.12.2026.
export const RHYME_LABEL = 'Обмен опытом';
export const RHYME_ICON = 'handshake';
const SIDES = { 'SYS-SNG': 'СНГ', 'SYS-WEST': 'Запад' };
export const sideOf = (region) => SIDES[region] || null;

export async function loadStock(db, now = Date.now()) {
  const { data: src, error: e } = await db.from('sources').select('id').in('region', Object.keys(SIDES));
  if (e) throw e;
  if (!src.length) return [];
  const { data, error } = await db
    .from('news')
    .select('id, original_url, title_original, content_original, content_summary, source_published_at, source:sources(name, region)')
    .in('source_id', src.map((s) => s.id))
    .eq('safety_flag', false)
    .eq('posted_to_telegram', false)
    .is('title_rewritten', null)
    .not('content_summary', 'is', null)
    .gte('fetched_at', new Date(now - RHYME_WAIT_DAYS * 24 * 3600 * 1000).toISOString())
    .order('fetched_at', { ascending: false })
    .limit(300);
  if (error) throw error;
  return data;
}

export const loadPairs = async (db) => (await getState(db, RHYME_KEY))?.pairs || {};
