// All AI calls go through OpenRouter with the knitter's own key.
// The model list is loaded live, because OpenRouter retires models often.
const PREFER = [
  /^google\/gemini-[\d.]+-flash$/,
  /^google\/gemini-[\d.]+-flash-lite$/,
  /^anthropic\/claude-haiku/,
  /^openai\/gpt-[\d.]+-mini$/,
  /^google\/gemini-.*flash/,
];
let modelCache = null;
export async function listModels() {
  if (modelCache) return modelCache;
  const r = await fetch('https://openrouter.ai/api/v1/models');
  if (!r.ok) throw new Error('Couldn’t load the model list from OpenRouter.');
  const j = await r.json();
  modelCache = (j.data || []).map(m => ({
    id: m.id, name: m.name || m.id, created: m.created || 0, ctx: m.context_length || 0,
    in: Number(m.pricing?.prompt) * 1e6, out: Number(m.pricing?.completion) * 1e6,
    image: (m.architecture?.input_modalities || []).includes('image') || /image/.test(m.architecture?.modality || ''),
  })).filter(m => m.image && m.ctx >= 32000 && Number.isFinite(m.in) && Number.isFinite(m.out)
    && m.in <= 1.5 && !/preview|exp|beta|:free|image-?gen|-image\b/i.test(m.id));
  return modelCache;
}
// Newest model of each preferred family, best first.
export async function recommendedModels() {
  const list = await listModels();
  const picks = [];
  for (const re of PREFER) {
    const best = list.filter(m => re.test(m.id) && !picks.includes(m)).sort((a, b) => b.created - a.created)[0];
    if (best) picks.push(best);
  }
  return picks;
}
// Rough cost of reading one longer pattern: about 90k tokens in, 25k out.
export const patternCost = m => (90000 * m.in + 25000 * m.out) / 1e6;
let onModelSwitch = () => {};
export function setModelSwitchHandler(fn) { onModelSwitch = fn; }
export const getKey = () => localStorage.getItem('orApiKey') || '';
export const setKey = k => (k ? localStorage.setItem('orApiKey', k) : localStorage.removeItem('orApiKey'));
// Keys made with an end date stop working then; remember it so the app can warn ahead.
export const getKeyExpiry = () => localStorage.getItem('orKeyExpires') || '';
export const setKeyExpiry = d => (d ? localStorage.setItem('orKeyExpires', d) : localStorage.removeItem('orKeyExpires'));
const fmtDate = d => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
export function keyExpiryNote() {
  const d = getKeyExpiry();
  if (!d || !getKey()) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(`${d}T00:00:00`) - today) / 86400000);
  if (days < 0) return `Your OpenRouter key expired on ${fmtDate(d)}. Make a new one at openrouter.ai/keys and paste it in Settings.`;
  if (days <= 7) return `Your OpenRouter key expires ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`} (${fmtDate(d)}). Make a new one at openrouter.ai/keys before then.`;
  return '';
}
export const getModel = () => localStorage.getItem('orModel') || '';
export const setModel = m => localStorage.setItem('orModel', m);

// ── Costs ────────────────────────────────────────────────────────────────────
// OpenRouter reports each request's cost in US dollars; keep a monthly tally per device.
const USAGE = 'ka-ai-usage';
const month = () => new Date().toISOString().slice(0, 7);
function recordCost(usd) {
  try {
    const u = JSON.parse(localStorage.getItem(USAGE) || '{}');
    u[month()] = (u[month()] || 0) + usd;
    localStorage.setItem(USAGE, JSON.stringify(u));
  } catch { /* the tally is only a convenience */ }
}
export function localUsage() {
  let u = {};
  try { u = JSON.parse(localStorage.getItem(USAGE) || '{}'); } catch { /* empty */ }
  return { month: u[month()] || 0, total: Object.values(u).reduce((a, b) => a + b, 0) };
}

async function orGet(path) {
  const r = await fetch(`https://openrouter.ai/api/v1/${path}`, { headers: { Authorization: `Bearer ${getKey()}` } });
  if (!r.ok) throw new Error(`OpenRouter ${r.status}`);
  return (await r.json()).data;
}
export const keyInfo = () => orGet('key');
export const credits = () => orGet('credits');

export async function usdToEur() {
  const today = new Date().toISOString().slice(0, 10);
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('ka-usd-eur')); } catch { /* none */ }
  if (cached?.date === today) return { rate: cached.rate, approx: false };
  for (const url of ['https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR', 'https://api.frankfurter.app/latest?from=USD&to=EUR']) {
    try {
      const r = await fetch(url);
      const rate = (await r.json()).rates?.EUR;
      if (rate) { localStorage.setItem('ka-usd-eur', JSON.stringify({ rate, date: today })); return { rate, approx: false }; }
    } catch { /* try the next source */ }
  }
  return { rate: cached?.rate || 0.86, approx: true };
}

export async function request(messages, opts = {}) {
  if (!getKey()) throw new Error('Add your OpenRouter key in Settings first.');
  if (!getModel()) {
    const rec = (await recommendedModels().catch(() => []))[0];
    if (!rec) throw new Error('Couldn’t find an AI model. Pick one in Settings.');
    setModel(rec.id);
  }
  try { return await attempt(messages, opts); }
  catch (e) {
    if (!e.modelGone) throw e;
    // The chosen model was retired: switch to the best current one and try once more.
    const old = getModel();
    const rec = (await recommendedModels().catch(() => [])).find(m => m.id !== old);
    if (!rec) throw new Error(`The model ${old} is no longer available. Pick another one in Settings.`);
    setModel(rec.id);
    onModelSwitch(old, rec);
    return attempt(messages, opts);
  }
}

async function attempt(messages, { maxTokens, timeout = 90000, temperature, json } = {}) {
  const key = getKey();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const body = { model: getModel(), messages, usage: { include: true } };
    if (maxTokens) body.max_tokens = maxTokens;
    // Structured answers don't need long hidden "thinking", which also eats into max_tokens.
    if (json) body.reasoning = { effort: 'low' };
    if (temperature != null) body.temperature = temperature;
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
        'HTTP-Referer': 'https://ef-erraticpatterns.github.io/Knit-Assistant', 'X-Title': 'Knit Assistant',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (res.status === 401) {
        const d = getKeyExpiry();
        throw new Error(d && new Date(`${d}T23:59:59`) < Date.now()
          ? `Your OpenRouter key expired on ${fmtDate(d)}. Make a new one at openrouter.ai/keys and paste it in Settings.`
          : 'OpenRouter rejected your key. If you gave it an end date, it may have run out. Check it in Settings.');
      }
      if (res.status === 402) throw new Error('Your OpenRouter credit has run out. Top up at openrouter.ai.');
      if (res.status === 429) throw new Error('Too many requests right now. Wait a minute and try again.');
      const msg = err.error?.message || `OpenRouter error ${res.status}`;
      if ([400, 404].includes(res.status) && /not a valid model|no endpoints|no longer (available|supported)|is not available|model.{0,60}(not found|does not exist|unavailable|deprecated|retired)/i.test(msg)) {
        throw Object.assign(new Error(msg), { modelGone: true });
      }
      throw new Error(msg);
    }
    const d = await res.json();
    if (typeof d.usage?.cost === 'number') recordCost(d.usage.cost);
    const text = d.choices?.[0]?.message?.content;
    if (json && d.choices?.[0]?.finish_reason === 'length') throw new Error('The AI’s answer was cut off before it finished.');
    if (!text) throw new Error('The AI sent back an empty answer. Try again.');
    return text;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The AI took too long to answer. Check your connection and try again.');
    throw e;
  } finally { clearTimeout(t); }
}

const ask = (user, system, maxTokens) =>
  request([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens, temperature: 0.1, json: true });

export function parseJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw.trim()); } catch {}
  const stripped = raw.replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
  try { return JSON.parse(stripped); } catch {}
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  if (s !== -1 && e > s) try { return JSON.parse(raw.slice(s, e + 1)); } catch {}
  return null;
}

// ── Reading the pattern ─────────────────────────────────────────────────────
export async function pdfText(blob) {
  if (typeof pdfjsLib === 'undefined') return '';
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  let text = '';
  for (let i = 1; i <= Math.min(pdf.numPages, 20); i++) {
    const c = await (await pdf.getPage(i)).getTextContent();
    text += c.items.map(it => it.str).join(' ') + '\n\n';
  }
  return text.trim().slice(0, 24000);
}

// Scanned PDFs have no text layer: render pages to images for the vision model.
export async function pdfPageImages(blob, maxPages = 8) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const out = [];
  for (let i = 1; i <= Math.min(pdf.numPages, maxPages); i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 1400 / Math.max(vp.width, vp.height));
    const v = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = v.width; c.height = v.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: v }).promise;
    out.push(c.toDataURL('image/jpeg', 0.8));
  }
  return out;
}

export function fileToJpegDataUrl(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not open that photo.')); };
    img.src = url;
  });
}

export async function transcribeImages(dataUrls, onPage) {
  let text = '';
  for (let i = 0; i < dataUrls.length; i++) {
    onPage?.(i + 1, dataUrls.length);
    const part = await request([{
      role: 'user',
      content: [
        { type: 'text', text: 'This is a page of a knitting pattern. Transcribe ALL the text exactly as written, including row-by-row instructions, size numbers in brackets, abbreviations and notes. If there is a chart, describe it row by row. Output only the transcription.' },
        { type: 'image_url', image_url: { url: dataUrls[i] } },
      ],
    }], { maxTokens: 8000, timeout: 120000 });
    text += part + '\n\n';
  }
  return text.trim().slice(0, 24000);
}

export async function analysePattern(text) {
  const raw = await ask(
    `Analyse this knitting pattern carefully. Return ONLY valid JSON (no markdown, no explanation):
{
  "patternName": "name",
  "garmentType": "sweater/hat/shawl/etc",
  "description": "1-2 sentence description",
  "materials": { "yarn": "...", "needles": "...", "gauge": "..." },
  "questions": [
    { "id": "size", "question": "Which size?", "type": "choice", "options": ["XS","S","M","L","XL"] }
  ]
}
Only include questions actually needed (sizes if multiple exist, versions if the pattern has variants). Use empty array if no questions needed.

Pattern text:
${text.slice(0, 5000)}`,
    'You are an expert knitting pattern analyst. Extract information accurately. Return ONLY valid JSON.'
  );
  const meta = parseJson(raw);
  if (!meta) throw new Error('The AI could not make sense of this pattern. Try again, or try another model in Settings.');
  return meta;
}

// Pass A: the full ordered list of sections, without instructions.
export async function planSections(text, answers) {
  const answerStr = Object.entries(answers).map(([k, v]) => `${k}: ${v}`).join(', ') || 'no choices needed';
  const raw = await ask(
    `Read this knitting pattern completely. User size choices: ${answerStr}.

List EVERY section from start to bind-off in order. Include gauge, cast-on, every body section, front/back/sleeve panels, neckline, finishing — everything. Do not skip any section.

Return ONLY valid JSON:
{
  "patternName": "name",
  "sizeChosen": "chosen size or One Size",
  "sections": [
    { "id": "s1", "title": "Gauge Swatch", "type": "setup", "badge": "Gauge",
      "description": "One plain-English sentence describing what this section does.",
      "progress": { "type": "rows", "target": 4, "label": "rows" } }
  ]
}

No "instructions" field yet — just the section list.
For progress.type: "rows", "rounds", "stitches", or "none".
For type: cast-on, ribbing, stockinette, increases, decreases, short-rows, cables, shaping, colorwork, finishing, setup.

Pattern:
${text.slice(0, 24000)}`,
    'You are an expert knitting pattern analyst. Return ONLY valid JSON with the complete section list.'
  );
  const plan = parseJson(raw);
  if (!plan?.sections?.length) throw new Error('The AI could not split this pattern into sections. Try again.');
  plan.sections = plan.sections.map((s, i) => ({
    ...s, id: s.id || `s${i}`, instructions: [], currentProgress: 0, currentStep: 0, isComplete: false, counters: [],
  }));
  return plan;
}

// Pass B: one section's instructions, with the full section order for boundaries.
export async function sectionInstructions(text, sections, idx, size) {
  const section = sections[idx];
  const orderedList = sections.map((s, i) => `${i + 1}. ${s.title}${i === idx ? '   ← THIS section' : ''}`).join('\n');
  const prevTitle = idx > 0 ? sections[idx - 1].title : null;
  const nextTitle = idx < sections.length - 1 ? sections[idx + 1].title : null;
  const raw = await ask(
    `You are extracting the step-by-step instructions for ONE section of a larger knitting pattern.

Full section order (for context only):
${orderedList}

You are filling section ${idx + 1}: "${section.title}" (${section.type}).
${size ? `The knitter is making size: ${size}. In "plain" and "stitchCount" give ONLY the numbers for this size (for example "cast on 37 sts", never "33 (35) 37 (39)"). Keep "original" exactly as the pattern writes it, with all sizes.` : ''}
Previous section (already completed by the knitter): ${prevTitle ? `"${prevTitle}"` : 'none — this is the first section'}
Next section (do NOT include its rows): ${nextTitle ? `"${nextTitle}"` : 'none — this is the last section'}

ACCURACY RULES — these matter most:
- Output ONLY the rows/rounds the knitter works DURING this section. Stop where the next section begins.
- The knitter has ALREADY finished every earlier section. Never repeat one-time setup steps that belong to an earlier section — e.g. casting on, returning held stitches to the needle, rejoining/reattaching yarn, or placing markers for the first time. If you see such a setup line, it belongs to the section where it first happens, not here.
- If THIS section is written by reference (e.g. "work same as front", "work as for back", "rep as for sleeve"), DO NOT output the reference sentence. Instead reproduce the ACTUAL rows from the referenced section that match THIS section's specific purpose.
- Every "original" must be a row/round the knitter actually works now in THIS section. If a row was already covered by a previous section, leave it out.

WRITING RULES:
- Write for a BEGINNER. Plain English for every instruction.
- For every row or round with a stitch pattern, add a "highlight" with the exact notation, starting with the row or round number when there is one (e.g. "Row 1: k2, p2 to end").
- Keep the exact pattern wording in "original". Write a friendly version in "plain".
- Include every abbreviation used with a clear beginner explanation.
- Whenever the pattern states how many stitches should be on the needles after a row or round (e.g. "(96 sts)", "you now have 120 stitches", "72 sts rem"), put that number in that instruction's "stitchCount" as a short phrase like "96 sts". Use the knitter's chosen size. Never invent a count the pattern doesn't give.
- In "endStitchCount", give the stitch count at the end of this section if the pattern states it, otherwise an empty string.
- Write each pattern row as its own instruction starting with its row number ("Row 3 (RS): …"). If rows are repeated, add the repeat line itself as an instruction, worded exactly as the pattern ("Repeat Rows 3–4 7 (8) 8 (9) more times").
- In "plan", write ONE short sentence for the knitter's size that sums up this section, e.g. "Rows 1–2 once, then the increase rows 3–4 twenty times: 42 rows, 40 stitches added." In "totalRows", give the number of rows (or rounds) worked in this section for that size, or 0 if the pattern says to work to a length.
- In "warnings", list 1–2 short sentences about common beginner mistakes or tricky moments specific to THIS section. Keep each warning under 15 words. Use an empty array if nothing is especially tricky.

Return ONLY valid JSON for this one section:
{
  "instructions": [
    {
      "step": 1,
      "original": "exact text from pattern",
      "plain": "friendly plain-English for a beginner",
      "highlight": "Row 1: k2, p2 repeat to end",
      "stitchCount": "",
      "abbreviations": [{"abbr": "k2", "meaning": "Knit 2 stitches — insert needle, wrap yarn, pull through"}]
    }
  ],
  "endStitchCount": "96 sts",
  "plan": "Rows 1–2 once, then Rows 3–4 twenty times: 42 rows.",
  "totalRows": 42,
  "warnings": ["Don't pull too tight — you need room to insert the needle on the next row"]
}

Omit "highlight" only if the instruction has no specific stitch pattern notation.

Full pattern text:
${text.slice(0, 24000)}`,
    'You are an expert knitting guide creator writing for beginners. You follow section boundaries exactly and never duplicate setup steps from earlier sections. Return ONLY valid JSON.',
    16000
  );
  const result = parseJson(raw);
  if (!result) throw new Error('The AI’s answer couldn’t be read.');
  if (!result.instructions?.length) throw new Error('No instructions came back for this section.');
  return { instructions: result.instructions, warnings: result.warnings || [], endStitchCount: result.endStitchCount || '', plan: result.plan || '', totalRows: Number(result.totalRows) || 0 };
}

// ── Who it's for ────────────────────────────────────────────────────────────
// Body measurements of the person a project is made for, so sizing and changes fit them.
export const MEASURES = [
  ['bust', 'Bust / chest (fullest part, at nipple level)'], ['upperChest', 'Upper chest / high bust (under the arms)'], ['underBust', 'Under bust'],
  ['waist', 'Waist'], ['hips', 'Hips'], ['shoulders', 'Shoulder width (tip to tip)'], ['neck', 'Neck'],
  ['shoulderToBust', 'Shoulder to bust point / nipple'], ['backLength', 'Back length (nape to waist)'],
  ['underarmToWaist', 'Underarm to waist'], ['armpitToHip', 'Underarm to hip'], ['armLength', 'Arm length (shoulder to wrist)'], ['armpitToWrist', 'Sleeve (underarm to wrist)'], ['upperArm', 'Upper arm'],
  ['wrist', 'Wrist'], ['head', 'Head'], ['footLength', 'Foot length'], ['footCirc', 'Foot around the widest part'],
];
let personFor = () => null;
export function setPersonLookup(fn) { personFor = fn; }
export function personText(person) {
  if (!person) return '';
  const m = person.measures || {};
  const lines = MEASURES.filter(([k]) => m[k]).map(([k, l]) => `- ${l}: ${m[k]} cm`);
  return `Made for ${person.name}.${lines.length ? `\nTheir body measurements:\n${lines.join('\n')}` : ''}${person.fit ? `\nHow they like things to fit: ${person.fit}` : ''}${person.notes ? `\nNotes: ${person.notes}` : ''}`;
}

// Pick a size from the pattern's size chart for one person.
export async function recommendSize(text, person) {
  const raw = await ask(
    `Recommend a size of this knitting pattern for one person.

${personText(person)}

Read the pattern's size chart / finished measurements and its intended ease. Compare with the person's body.
Return ONLY valid JSON:
{
  "size": "the size label exactly as the pattern names it",
  "index": 1,
  "finished": "the finished measurement of that size, e.g. 101 cm chest",
  "ease": "the ease this gives them, e.g. +6 cm",
  "why": "2–3 plain sentences: why this size, and what the next size up or down would mean",
  "adjust": ["short, concrete length or fit adjustments for their body, e.g. 'Body: knit 3 cm longer before the ribbing'"]
}
"index" is the 1-based position of that size in the pattern's list of sizes. If a measurement you need is missing, say so in "why" and give your best choice.

Pattern:
${String(text || '').slice(0, 14000)}`,
    'You are an expert knitwear designer who fits patterns to real bodies. Be precise with numbers. Return ONLY valid JSON.',
    3000
  );
  const r = parseJson(raw);
  if (!r?.size) throw new Error('No size came back. Try again.');
  return { size: String(r.size), index: Number(r.index) || null, finished: r.finished || '', ease: r.ease || '', why: r.why || '', adjust: (r.adjust || []).filter(Boolean), at: Date.now() };
}

// Plan a change the knitter wants to make to the pattern, part by part.
export async function planModification(project, wish) {
  const secs = project.guide?.sections || [];
  const cur = secs.find(x => x.id === project.guide?.currentId);
  const list = secs.map((x, i) => {
    const rows = (x.instructions || []).map((it, k) => `     step ${k + 1}: ${it.original || it.plain}`).join('\n');
    return `${i + 1}. ${x.title}${x === cur ? `   ← knitter is here (${x.currentProgress || 0} ${x.progress?.label || 'rows'} done)` : ''}${x.isComplete ? '   (done)' : ''}\n${rows}`;
  }).join('\n');
  const raw = await ask(
    `A knitter wants to change their pattern. Work out exactly what they need to do differently, part by part.

Pattern: ${project.guide?.patternName || project.name}
Size they are making: ${project.guide?.sizeChosen || 'unknown'}
${personFor(project) ? personText(personFor(project)) + '\nUse these measurements to place the change (e.g. how many rows to a body point, at their row gauge).\n' : ''}${project.notes ? `Their notes: ${project.notes.slice(0, 1500)}\n` : ''}
Parts of the pattern, with their steps:
${list.slice(0, 14000)}

What they want to change:
"${wish}"

RULES:
- Only list parts that actually change. Say clearly if the part they are on now needs nothing different.
- Use the numbers for their size. Be concrete: rows, stitch counts, where to stop, what to cast on or join.
- If something depends on their body or on a measurement you don't know, give the rule to work it out (e.g. "measure from shoulder to bust point") and put the question in "questions".
- Mention materials the change needs (e.g. a different zip type or length).
- Never invent rows the pattern doesn't have; describe the change relative to the pattern's own steps.

Return ONLY valid JSON:
{
  "title": "short name, e.g. Zip to the chest, then knit in the round",
  "summary": "2–3 plain sentences: what changes overall and why",
  "now": "one sentence: does the part they are on now change? what to do there",
  "questions": ["anything you need from them, or empty"],
  "materials": "what to buy or change, or empty string",
  "parts": [
    { "part": 3, "change": "what to do differently in this part, with numbers", "steps": [ { "step": 2, "instead": "what to do instead of this step" } ] }
  ]
}

Full pattern text:
${(project.patternText || '').slice(0, 20000)}`,
    'You are an expert knitting designer who helps knitters modify patterns safely. You are precise with numbers and honest about what you cannot know. Return ONLY valid JSON.',
    8000
  );
  const r = parseJson(raw);
  if (!r?.title || !Array.isArray(r.parts)) throw new Error('The plan couldn’t be read. Try again.');
  return {
    title: r.title, summary: r.summary || '', now: r.now || '', materials: r.materials || '',
    questions: (r.questions || []).filter(Boolean),
    parts: r.parts.map(x => ({
      sectionId: secs[(Number(x.part) || 0) - 1]?.id, change: x.change || '',
      steps: (x.steps || []).map(y => ({ step: (Number(y.step) || 0) - 1, instead: y.instead || '' })).filter(y => y.step >= 0 && y.instead),
    })).filter(x => x.sectionId && (x.change || x.steps.length)),
  };
}

export async function adviseDeviation(project, s, userText) {
  const instrText = (s.instructions || []).slice(0, 12)
    .map((it, i) => `${i + 1}. ${it.plain}${it.original ? `  [pattern: ${it.original}]` : ''}`).join('\n') || '(no instructions captured)';
  const target = s.progress?.target ? `${s.currentProgress || 0} of ${s.progress.target} ${s.progress.label || 'rows'}` : 'n/a';
  const raw = await ask(
    `You are advising a knitter who has deviated from the pattern.

Pattern: ${project.guide?.patternName || project.name}
Current section: "${s.title}" (${s.type || 'section'})
What this section does: ${s.description || '(no description)'}
Instructions for this section:
${instrText}
Progress: ${target}
${personFor(project) ? '\n' + personText(personFor(project)) + '\n' : ''}
The knitter says:
"${userText}"

Judge how much this deviation matters for THIS section. Small stitch-count differences (1–2 sts) are often fine in plain body/stockinette areas, but matter a lot where shaping, symmetry or fit depend on exact counts (armholes, necklines, shoulders, raglan lines), or where a later step needs an exact number.

Return ONLY valid JSON:
{
  "verdict": "safe" | "caution" | "avoid",
  "advice": "2–4 short, encouraging sentences in plain English. If safe: say so and explain exactly how to adjust the remaining rows or counts. If caution: explain the risk and how to decide. If avoid: gently explain why keeping it changes the shape/fit, and what to do instead.",
  "adjusted": "optional corrected version of the current instruction using their numbers, or empty string"
}`,
    'You are an expert knitting advisor. You give accurate, practical, encouraging guidance and make smart judgments about when pattern deviations are safe to keep. Return ONLY valid JSON.',
    1200
  );
  const r = parseJson(raw);
  if (!r?.advice) throw new Error('No advice came back. Try again.');
  return { verdict: ['safe', 'caution', 'avoid'].includes(r.verdict) ? r.verdict : 'caution', advice: r.advice, adjusted: r.adjusted || '' };
}

// ── Chat ────────────────────────────────────────────────────────────────────
export function chatSystemPrompt(p, section) {
  let prompt = `You are a friendly, knowledgeable knitting expert. Help with reading patterns, abbreviations and techniques, fixing mistakes, yarn substitutions, sizing and pattern maths. Be concise and practical, and explain jargon. Use metric units unless asked otherwise.`;
  if (!p) return prompt;
  prompt += `\n\nThe knitter is asking about their project "${p.name}"${p.designer ? ` (${p.designer})` : ''}.`;
  if (p.sizes) prompt += `\nSize / fit: ${p.sizes}`;
  if (p.pick?.yarn) prompt += `\nYarn they're using: ${p.pick.yarn}${p.pick.needles ? `, needles ${p.pick.needles}` : ''}.`;
  if (p.pattern?.yarn) prompt += `\nThe pattern calls for: ${p.pattern.yarn}${p.pattern.gauge ? `, gauge ${p.pattern.gauge}` : ''}.`;
  if (personFor(p)) prompt += `\n${personText(personFor(p))}`;
  if (p.notes) prompt += `\nTheir notes:\n${p.notes.slice(0, 1500)}`;
  if (p.patternText) prompt += `\n\nPattern text (may be truncated):\n${p.patternText.slice(0, 3000)}`;
  if (section) {
    prompt += `\n\nThey are working on the "${section.title}" section. ${section.description || ''}`;
    if (section.progress?.target) prompt += ` They have done ${section.currentProgress || 0} of ${section.progress.target} ${section.progress.label || 'rows'}.`;
    const instr = (section.instructions || []).slice(0, 8).map((x, i) => `${i + 1}. ${x.plain}`).join('\n');
    if (instr) prompt += `\nInstructions for this section:\n${instr}`;
  }
  return prompt;
}

export const chat = (system, history) =>
  request([{ role: 'system', content: system }, ...history], { timeout: 45000 });
