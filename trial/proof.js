// Проба вычитки (24.12.2026). Базы не касается, в Telegram ничего не шлёт.
// 1. Тексты с известными ошибками и хорошие тексты: что ловит дешёвая вычитка, не портит ли хорошее.
//    Только Flash без раздумий. Предохранитель: потрачено 5 центов — проба останавливается.
// 2. Свежие посты нынешним рерайтом — вычитка до и после.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { FAST } from '../lib/llm.js';
import { spentNow } from '../lib/budget.js';
import { proofread } from '../lib/proof.js';
import { fetchArticleText, rewriteStory, violatesRules } from '../scripts/filter.js';
const read = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
const C = read('./cases.json'); const S = read('./stories.json');
const LIMIT_USD = 0.05;
const stop = () => spentNow() >= LIMIT_USD;
const dir = new URL('./report/', import.meta.url); mkdirSync(dir, { recursive: true });
const save = () => writeFileSync(new URL('proof.md', dir), `${L.join('\n')}\n`);
let done = 0; const T0 = Date.now();
const tick = (what) => console.log(`${((Date.now() - T0) / 1000).toFixed(0)} с · ${++done} · ${what}`);
async function pool(items, limit, fn) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) { const k = next++; if (stop()) { out[k] = { error: 'предохранитель 5 центов' }; continue; } for (let a = 0; ; a++) { try { out[k] = await fn(items[k]); break; } catch (e) { tick(`сбой: ${String(e.message || e).slice(0, 80)}`); if (a < 1) { await new Promise((r) => setTimeout(r, 3000)); continue; } out[k] = { error: String(e.message || e).slice(0, 90) }; break; } } }
  }));
  return out;
}
const show = (r) => r.error ? `сбой ${r.error}` : `${r.ok ? 'пропустил' : 'СНЯЛ'}; замечаний ${r.problems.length}${r.problems.map((p) => `\n  - [${p.kind}] «${p.phrase}» — ${p.why}`).join('')}${r.left.length ? `\n  - осталось: ${r.left.map((p) => p.phrase || p.why).join('; ')}` : ''}`;
const L = ['# Проба вычитки', '', `Запуск ${new Date().toISOString()}`, ''];
const src = await pool(C, 4, async (c) => (await Promise.all(c.urls.map((u) => fetchArticleText(u)))).map((t) => t || '').join('\n\n---\n\n'));
L.push(`Источники: ${src.map((t, k) => `${C[k].name} — ${t.length}`).join('; ')}`, ''); save();
async function stage(name, engine, list) {
  const t0 = Date.now(); const O = [];
  const run = await pool(list, 3, async (c) => { const r = await proofread({ ...c, source: src[C.indexOf(c)] }, { engine }); tick(`${name} ${c.name}`); return r; });
  const same = (r, c) => r.title === c.title && r.summary === c.summary;
  const count = (bad, f) => list.filter((c, k) => Boolean(c.bad) === bad && !run[k].error && f(run[k], c)).length;
  O.push(`## ${name}`, '', `Поймал ошибок ${count(true, (r, c) => !r.ok || !`${r.title} ${r.summary}`.includes(c.bad))} из ${list.filter((c) => c.bad).length}; тронул хороших текстов ${count(false, (r, c) => !r.ok || !same(r, c))} из ${list.filter((c) => !c.bad).length}; сбоев ${run.filter((r) => r.error).length}; ${((Date.now() - t0) / 1000).toFixed(0)} с`, '');
  list.forEach((c, k) => O.push(`### ${c.name}${c.bad ? ` — ошибка: ${c.why}` : ' — хороший'}`, '', `Было: **${c.title}** ${c.summary}`, '', show(run[k]), ...(run[k].error || same(run[k], c) ? [] : ['', `Стало: **${run[k].title}** ${run[k].summary}`]), ''));
  L.push(...O); save();
}
await stage('Flash без раздумий', FAST, C);
const afterCases = spentNow();
const F = ['## Свежие посты нынешним рерайтом', ''];
const fresh = [15, 3, 11, 2, 19, 14].map((n) => S[n - 1]);
const made = await pool(fresh, 2, async (s) => {
  const text = await fetchArticleText(s.url); if (!text) return { error: 'текст не открылся' };
  const title = (await extract(s.url).catch(() => null))?.title || s.t;
  const p = await rewriteStory({ title, excerpt: text, src: new URL(s.url).hostname });
  const post = { title: p.title, summary: p.summary, source: text };
  const rule = (a, b) => violatesRules(b, a);
  const one = (engine) => proofread(post, { engine, rule }).catch((e) => ({ error: String(e.message || e).slice(0, 80) }));
  const flash = await one(FAST); tick(`пост №${s.n}`);
  return { p, flash };
});
made.forEach((m, k) => {
  F.push(`### №${fresh[k].n}`, '');
  if (m.error) { F.push(m.error, ''); return; }
  F.push(`Рерайт (${m.p.summary.length} зн.): **${m.p.title}** ${m.p.summary}`, '');
  for (const [n, r] of [['Flash', m.flash]]) F.push(`${n}: ${show(r)}`, ...(r.error || r.title === m.p.title && r.summary === m.p.summary ? [] : [`  Стало (${r.summary.length} зн.): **${r.title}** ${r.summary}`]), '');
});
L.push(...F, `## Цена`, '', `16 текстов: $${afterCases.toFixed(4)}; ${fresh.length} новых постов с рерайтом: $${(spentNow() - afterCases).toFixed(4)}; всего $${spentNow().toFixed(4)}`); save();
console.log(`потрачено $${spentNow().toFixed(4)}`);
