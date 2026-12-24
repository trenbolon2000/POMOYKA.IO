// Проба моделей DeepSeek (24.12.2026). Базы не касается, в Telegram ничего не шлёт.
// Четыре варианта оценивают 20 историй владельца (примеры — только из другой половины
// списка), каждую дважды: насколько близко к его оценкам и повторяется ли ответ.
// Потом два варианта пишут одни и те же посты — для слепого сравнения.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extract } from '@extractus/article-extractor';
import { findMat } from '../lib/mat.js';
import { NOMAT_RULE, PEOPLE_RULE, EDITOR_PROMPT, fetchArticleText, stage1Messages, stage2Messages } from '../scripts/filter.js';

const { LLM_BASE_URL, LLM_API_KEY } = process.env;
const S = JSON.parse(readFileSync(new URL('./stories.json', import.meta.url), 'utf8'));
// цена за 1 млн токенов вне часов пик: вход мимо кэша, вход из кэша, ответ
const V = [
  { id: 'Flash как сейчас', model: 'deepseek-flash', body: {}, price: [0.15, 0.003, 0.6] },
  { id: 'Flash без раздумий', model: 'deepseek-flash', body: { thinking: { type: 'disabled' } }, price: [0.15, 0.003, 0.6] },
  { id: 'Pro с раздумьями', model: 'deepseek-v4-pro', body: {}, price: [0.66, 0.022, 1.98] },
  { id: 'Pro без раздумий', model: 'deepseek-v4-pro', body: { thinking: { type: 'disabled' } }, price: [0.66, 0.022, 1.98] },
];
const PAIRS = [[6, 9], [8, 5], [12, 7], [18, 3], [14, 15]];
const SINGLES = [13, 14, 10, 17];
const host = (u) => new URL(u).hostname.replace(/^www\./, '');
const short = (e) => String(e?.message || e).slice(0, 90);

async function call(v, { system, user, temperature = 0.4 }, stat) {
  const t = Date.now();
  const res = await fetch(`${LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(180_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LLM_API_KEY}` },
    body: JSON.stringify({ model: v.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature, response_format: { type: 'json_object' }, ...v.body }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 80)}`);
  const d = await res.json();
  const u = d.usage || {}; const hit = u.prompt_cache_hit_tokens || 0;
  stat.calls++; stat.ms += Date.now() - t; stat.out += u.completion_tokens || 0; stat.served = d.model;
  stat.usd += (((u.prompt_tokens || 0) - hit) * v.price[0] + hit * v.price[1] + (u.completion_tokens || 0) * v.price[2]) / 1e6;
  const c = d.choices?.[0]?.message?.content || '';
  return JSON.parse(c.match(/\{[\s\S]*\}/)?.[0] || 'null') ?? (() => { throw new Error('не JSON'); })();
}
async function pool(items, limit, fn) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const k = next++;
      for (let a = 0; ; a++) {
        try { out[k] = await fn(items[k], k); break; } catch (e) {
          if (a < 2) { await new Promise((r) => setTimeout(r, 2000 * (a + 1))); continue; }
          out[k] = { error: short(e) }; break;
        }
      }
    }
  }));
  return out;
}
const block = (list) =>
  '\n\n### Абсурд систем (якоря оценки, дополнение к БЛОКУ 1)\n\n' +
  'Смешон не человек, а правило: все действовали по инструкции, а вышел бред. Суды, мэрии, штрафы, справки, школы, корпорации. ' +
  'Не подходит: коррупция и воровство без нелепости, трагедии, война, репрессии, обычные новости о законах, тарифах и судах.\n\n' +
  list.map((s) => `- ${s.t} — **${s.mark}**`).join('\n') +
  '\n\nСуд, мэрия, штраф, полиция или ведомство в такой истории — ещё не политика и не криминал: safety_flag = false. ' +
  'Флаг остаётся за войной, репрессиями, партийной борьбой, насилием и гибелью людей. Важна сама нелепость правила, ' +
  'а не то, насколько смешно написан заголовок.';
const ASK = '\n\nОцени новость по ЗАГОЛОВКУ';
const half = (k) => Math.floor(k / 2) % 2;
const zone = (x) => (x.flag || !x.absurd || x.score < 5 ? 0 : x.score >= 8 ? 2 : 1);
const want = (m) => (m >= 8 ? 2 : 1);

await pool(S, 4, async (s) => {
  s.title = (await extract(s.url).catch(() => null))?.title || s.t;
  s.text = (await fetchArticleText(s.url)) || null;
});
const L = ['# Проба моделей', '', `Запуск ${new Date().toISOString()}`, '', '| Вариант | Взял (5+) из 20 | Решение как у владельца | Средний промах | Ответ сменился при повторе | Сбоев | Секунд на ответ | Токенов в ответе | Цена 1000 оценок, $ | Ответила |', '|---|---|---|---|---|---|---|---|---|---|'];
const table = [];
for (const v of V) {
  const stat = { calls: 0, ms: 0, out: 0, usd: 0, served: '' };
  const run = () => pool(S, 5, async (s, k) => {
    const m = stage1Messages({ title: s.title, excerpt: (s.text || s.t).slice(0, 2500), src: host(s.url) });
    if (!m.system.includes(ASK)) throw new Error('промпт этапа 1 изменился');
    const r = await call(v, { ...m, system: m.system.replace(ASK, () => block(S.filter((_, j) => half(j) !== half(k))) + ASK) }, stat);
    return { score: Number(r.score) || 0, flag: Boolean(r.safety_flag), absurd: Boolean(r.is_absurd) };
  });
  const a = await run(); const b = await run();
  table.push(a);
  const both = [...a.map((x, k) => [x, k]), ...b.map((x, k) => [x, k])].filter(([x]) => !x.error);
  const n = both.length || 1;
  L.push(`| ${v.id} | ${(both.filter(([x]) => zone(x) > 0).length / 2).toFixed(1)} | ${(both.filter(([x, k]) => zone(x) === want(S[k].mark)).length / 2).toFixed(1)} | ${(both.reduce((q, [x, k]) => q + Math.abs(x.score - S[k].mark), 0) / n).toFixed(1)} | ${a.filter((x, k) => !x.error && !b[k].error && (x.score !== b[k].score || zone(x) !== zone(b[k]))).length} из 20 | ${40 - both.length} | ${(stat.ms / stat.calls / 1000).toFixed(1)} | ${Math.round(stat.out / stat.calls)} | ${((stat.usd / stat.calls) * 1000).toFixed(2)} | ${stat.served} |`);
  console.log(L.at(-1));
}
L.push('', `| № | Владелец | ${V.map((v) => v.id).join(' | ')} | История |`, `|---|---|${V.map(() => '---').join('|')}|---|`);
S.forEach((s, k) => L.push(`| ${s.n} | ${s.mark} | ${table.map((t) => (t[k].error ? 'сбой' : `${t[k].score}${t[k].flag ? ' флаг' : ''}${t[k].absurd ? '' : ' нет'}`)).join(' | ')} | ${s.t.slice(0, 60)} |`));

const STRAIGHT =
  'Ключевую деталь называй прямо, без эвфемизмов: шутка про размер члена — это «размер члена», а не «мужское достоинство» и не «анатомия». ' +
  'Самую нелепую деталь ставь последней. Не заканчивай юридическим хвостом («решение обжалуют», «проводится проверка»). ' +
  'Если штраф или решение потом отменили — скажи об этом.';
const rhyme = ([a, b]) => ({
  system:
    'Ты — автор Telegram-канала абсурдных новостей. Ниже материалы редактора (примеры авторского стиля).\n\n' + EDITOR_PROMPT +
    '\n\nСейчас — рифма: ОДИН пост из ДВУХ настоящих новостей на один мотив, одна из СНГ, другая с Запада.\n' +
    '- rewritten_title_ru: короткий заголовок, который накрывает обе истории (без мата);\n' +
    '- summary_ru: два коротких абзаца, в каждом одна история, 1–2 предложения. Каждый начинается с места. Абзацы построены одинаково, чтобы рифма была слышна.\n' +
    'НИКАКОГО вывода, сравнения, морали и слов «а тем временем», «везде одинаково», «тоже»: читатель рифмует сам. Не больше 500 символов.\n' +
    `${NOMAT_RULE}\n${STRAIGHT}\nНе называй по имени частных людей. СТРОГО: только факты из текстов. Верни строгий JSON: {"rewritten_title_ru": string, "summary_ru": string}\n\n${PEOPLE_RULE}`,
  user: [a, b].map((n) => S[n - 1]).map((s) => `НОВОСТЬ (${s.side}). КОРОТКО: ${s.t}\nТЕКСТ: ${(s.text || '').slice(0, 3500)}`).join('\n\n'),
});
const single = (n) => {
  const s = S[n - 1]; const m = stage2Messages({ title: s.title, excerpt: s.text || s.t, src: host(s.url) });
  return { ...m, system: `${m.system}\n\n${STRAIGHT}`, user: `${m.user}\nСУТЬ: ${s.t}` };
};
const jobs = [...PAIRS.map((p) => ({ name: `Рифма ${p.join('+')}`, m: rhyme(p) })), ...SINGLES.map((n) => ({ name: `Одна №${n}`, m: single(n) }))];
const writers = [V[0], V[2]]; const cost = writers.map(() => ({ calls: 0, ms: 0, out: 0, usd: 0 }));
const texts = await Promise.all(writers.map((v, w) => pool(jobs, 3, (j) => call(v, j.m, cost[w]))));
L.push('', '## Слепое сравнение текстов', '');
const key = [];
jobs.forEach((j, k) => {
  const swap = Math.random() < 0.5; const order = swap ? [1, 0] : [0, 1];
  key.push(`${j.name}: А — ${writers[order[0]].id}, Б — ${writers[order[1]].id}`);
  L.push(`### ${j.name}`, '');
  order.forEach((w, i) => { const r = texts[w][k]; L.push(r.error ? `${'АБ'[i]}. сбой ${r.error}` : `**${'АБ'[i]}. ${r.rewritten_title_ru}** (мат: ${findMat(`${r.rewritten_title_ru} ${r.summary_ru}`).length}, ${String(r.summary_ru).length} зн.)\n\n${r.summary_ru}`, ''); });
});
L.push('## Ключ', '', ...key.map((x) => `- ${x}`), '', ...writers.map((v, w) => `${v.id}: ${((cost[w].usd / cost[w].calls) * 1000).toFixed(2)} $ за 1000 текстов, ${(cost[w].ms / cost[w].calls / 1000).toFixed(0)} с на текст.`));
const dir = new URL('./report/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('models.md', dir), `${L.join('\n')}\n`);
