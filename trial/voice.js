// Проба голоса владельца (25.12.2026): нынешний рерайт против lib/voice.js, вслепую.
// Базы не касается, в Telegram ничего не шлёт. Потрачено 5 центов — останавливается.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { spentNow } from '../lib/budget.js';
import { postMat } from '../lib/mat.js';
import { proofread } from '../lib/proof.js';
import { voicePost, writeVoice } from '../lib/voice.js';
import { fetchArticleText, rewriteStory } from '../scripts/filter.js';
const LIMIT_USD = 0.05;
const S = JSON.parse(readFileSync(new URL('./stories.json', import.meta.url), 'utf8'));
// Историй из образцов владельца здесь нет, иначе модель просто повторит их.
const LIST = [...[13, 10, 18, 12, 1, 7, 11].map((n) => S[n - 1]),
  { n: 'кот', url: 'https://www.dakotanewsnow.com/2026/12/02/cat-shipped-600-miles-home-after-getting-sealed-amazon-return-box/', t: 'Cat shipped 600 miles from home after getting sealed in Amazon return box' }];
const L = ['# Проба голоса', '', `Запуск ${new Date().toISOString()}`, '']; const key = [];
const dir = new URL('./report/', import.meta.url); mkdirSync(dir, { recursive: true });
const save = () => writeFileSync(new URL('voice.md', dir), `${[...L, '## Ключ', '', ...key.map((k) => `- ${k}`), '', `Цена: $${spentNow().toFixed(4)}`].join('\n')}\n`);
const notes = (r) => `${r.ok ? '' : 'СНЯТ; '}замечаний ${r.problems.length}${r.problems.map((p) => `; [${p.kind}] «${p.phrase}» — ${p.why}`).join('')}`;
const rule = (max) => (t, s) => (postMat(t, s).length ? 'мат' : s.length > max ? 'стало длиннее' : null);
async function now(input, source) {
  const r = await rewriteStory(input);
  const p = await proofread({ title: r.title, summary: r.summary, source }, { rule: rule(r.summary.length + 60) });
  return { ...p, was: null, log: `повтор: ${r.retried}; ${notes(p)}` };
}
async function own(input, source) {
  const r = await writeVoice(input);
  const summary = voicePost(r);
  const p = await proofread({ title: r.title, summary, source, opinion: true }, { rule: rule(summary.length + 80) });
  const changed = p.title !== r.title || p.summary !== summary;
  return { ...p, ok: p.ok && !r.problem, was: changed ? `${r.title} | ${summary}` : null, log: `герой: ${r.hero}; повтор: ${r.retried || 'нет'}; осталось: ${r.problem || 'ничего'}; ${notes(p)}` };
}
for (const s of LIST) {
  if (spentNow() >= LIMIT_USD) { L.push(`### ${s.n}: предохранитель 5 центов`, ''); save(); continue; }
  try {
    const text = await fetchArticleText(s.url);
    if (!text) { L.push(`### ${s.n}: статья не открылась`, ''); save(); continue; }
    const title = (await extract(s.url).catch(() => null))?.title || s.t;
    const input = { title, excerpt: text, src: new URL(s.url).hostname };
    const r = [await now(input, `${title}\n${text}`), await own(input, `${title}\n${text}`)];
    const o = Math.random() < 0.5 ? [1, 0] : [0, 1];
    L.push(`### ${s.n}`, '');
    o.forEach((w, i) => L.push(`**${'АБ'[i]}. ${r[w].title}** (${r[w].summary.length} зн.)`, '', r[w].summary, ''));
    L.push(`Источник: ${s.url}`, '');
    key.push(`${s.n}: А — ${o[0] ? 'владелец' : 'нынешний'}, Б — ${o[1] ? 'владелец' : 'нынешний'}`, `  нынешний: ${r[0].log}`, `  владелец: ${r[1].log}${r[1].was ? `; до вычитки: ${r[1].was}` : ''}`);
    console.log(`${s.n} · $${spentNow().toFixed(4)}`);
  } catch (e) { L.push(`### ${s.n}: сбой ${String(e.message || e).slice(0, 100)}`, ''); console.log(`${s.n} сбой ${e.message}`); }
  save();
}
save();
