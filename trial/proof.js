// Проба вычитки (24.12.2026). Базы не касается, в Telegram ничего не шлёт.
// 1. Тексты с известными ошибками и хорошие тексты: что ловит Flash, что Pro, кто портит хорошее.
// 2. Свежие посты нынешним рерайтом — вычитка до и после.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { PRO } from '../lib/llm.js';
import { proofread } from '../lib/proof.js';
import { fetchArticleText, rewriteStory, violatesRules } from '../scripts/filter.js';
const read = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
const C = read('./cases.json'); const S = read('./stories.json');
const FLASH = { model: process.env.LLM_MODEL, timeoutMs: 120_000 };
const E = [['Flash', FLASH], ['Pro', PRO]];
async function pool(items, limit, fn) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) { const k = next++; for (let a = 0; ; a++) { try { out[k] = await fn(items[k]); break; } catch (e) { if (a < 2) { await new Promise((r) => setTimeout(r, 3000)); continue; } out[k] = { error: String(e.message || e).slice(0, 90) }; break; } } }
  }));
  return out;
}
const show = (r) => r.error ? `сбой ${r.error}` : `${r.ok ? 'пропустил' : 'СНЯЛ'}; замечаний ${r.problems.length}${r.problems.map((p) => `\n  - [${p.kind}] «${p.phrase}» — ${p.why}`).join('')}${r.left.length ? `\n  - осталось: ${r.left.map((p) => p.phrase || p.why).join('; ')}` : ''}`;
const L = ['# Проба вычитки', '', `Запуск ${new Date().toISOString()}`, ''];
const src = await pool(C, 4, async (c) => (await Promise.all(c.urls.map((u) => fetchArticleText(u)))).map((t) => t || '').join('\n\n---\n\n'));
const sum = [];
const body = [];
const res = [];
for (const [name, engine] of E) {
  const t0 = Date.now();
  const twice = [await pool(C, 4, (c) => proofread({ ...c, source: src[C.indexOf(c)] }, { engine })), await pool(C, 4, (c) => proofread({ ...c, source: src[C.indexOf(c)] }, { engine }))];
  const caught = (r, c) => !r.error && (!r.ok || !`${r.title} ${r.summary}`.includes(c.bad));
  const changed = (r, c) => !r.error && (!r.ok || r.title !== c.title || r.summary !== c.summary);
  const n = (f, bad) => twice.map((run) => C.filter((c, k) => Boolean(c.bad) === bad && f(run[k], c)).length).join(' и ');
  sum.push(`${name}: поймал ошибок ${n(caught, true)} из ${C.filter((c) => c.bad).length}; тронул хороших текстов ${n(changed, false)} из ${C.filter((c) => !c.bad).length}; ${((Date.now() - t0) / 1000).toFixed(0)} с на два прогона`);
  console.log(sum.at(-1)); res.push(twice);
}
C.forEach((c, k) => {
  body.push(`### ${c.name}${c.bad ? ` — ошибка: ${c.why}` : ' — хороший'}${src[k].length < 200 ? ' (ИСТОЧНИК НЕ ОТКРЫЛСЯ)' : ''}`, '', `Было: **${c.title}** ${c.summary}`, '');
  E.forEach(([name], e) => res[e].forEach((run, i) => body.push(`${name}, прогон ${i + 1}: ${show(run[k])}`, ...(run[k].error || (run[k].title === c.title && run[k].summary === c.summary) ? [] : [`  Стало: **${run[k].title}** ${run[k].summary}`]), '')));
});
L.push(...sum, '', '## Известные тексты', '', ...body, '## Свежие посты нынешним рерайтом', '');
const fresh = [15, 3, 11, 1, 2, 19, 18, 4, 16, 20, 14, 7].map((n) => S[n - 1]);
const made = await pool(fresh, 3, async (s) => {
  const text = await fetchArticleText(s.url); if (!text) return { error: 'текст не открылся' };
  const title = (await extract(s.url).catch(() => null))?.title || s.t;
  const p = await rewriteStory({ title, excerpt: text, src: new URL(s.url).hostname });
  const post = { title: p.title, summary: p.summary, source: text };
  return { p, flash: await proofread(post, { engine: FLASH, rule: (a, b) => violatesRules(b, a) }), pro: await proofread(post, { engine: PRO, rule: (a, b) => violatesRules(b, a) }) };
});
made.forEach((m, k) => {
  L.push(`### №${fresh[k].n}`, '');
  if (m.error) { L.push(m.error, ''); return; }
  L.push(`Рерайт (${m.p.summary.length} зн.): **${m.p.title}** ${m.p.summary}`, '');
  for (const [n, r] of [['Flash', m.flash], ['Pro', m.pro]]) L.push(`${n}: ${show(r)}`, ...(r.title === m.p.title && r.summary === m.p.summary ? [] : [`  Стало (${r.summary.length} зн.): **${r.title}** ${r.summary}`]), '');
});
const dir = new URL('./report/', import.meta.url); mkdirSync(dir, { recursive: true }); writeFileSync(new URL('proof.md', dir), `${L.join('\n')}\n`);
