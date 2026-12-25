#!/usr/bin/env node
// Assay's own test: a small private question bank, run every week through free API allowances.
// Built with the llm-evaluation pattern: an evaluation suite of rule-based metrics, per-model
// benchmark results with uncertainty, paired A/B comparison between models, and a regression check
// against the previous round. No model judges another model: every answer is checked by rule.
//
// Free and safe by design
// - Only free API allowances, keys set by the owner as repository secrets. No card, no spend.
//   Missing key, unknown model, daily limit or any error: that model is skipped and the run carries on.
// - The bank is encrypted in the repo (autotest/bank.enc); AUTOTEST_KEY decrypts it in memory only.
//   Questions and answers are never written to the repo or the log. What is published: per-question
//   right or wrong, categories, scores, and a SHA-256 fingerprint of every question asked.
// - Fresh numbers every round (the seed comes from the secret key and the ISO week), so a question
//   seen once does not give next week's answer.
// - A round is one ISO week. Each daily run asks up to the daily budget per model and resumes the next day.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "autotest");
const cfg = JSON.parse(await fs.readFile(path.join(DIR, "config.json"), "utf8"));
const log = (...a) => console.log("[autotest]", ...a);
const warn = m => console.log(process.env.GITHUB_ACTIONS ? `::warning::${m}` : `[autotest] WARNING ${m}`);
const readJSON = async (f, d) => { try { return JSON.parse(await fs.readFile(path.join(ROOT, f), "utf8")); } catch { return d; } };
const writeJSON = async (f, o) => { await fs.mkdir(path.dirname(path.join(ROOT, f)), { recursive: true }); await fs.writeFile(path.join(ROOT, f), JSON.stringify(o, null, 2) + "\n"); };
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const NOW = process.env.ASSAY_TODAY ? new Date(process.env.ASSAY_TODAY + "T12:00:00Z") : new Date();
const TODAY = NOW.toISOString().slice(0, 10);
const started = Date.now();

/* ISO week, e.g. 2026-W52. */
export function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 864e5 + 1) / 7)).padStart(2, "0")}`;
}
/* Seeded random source (mulberry32) with helpers the bank uses. */
export function rng(seedHex) {
  let a = parseInt(seedHex.slice(0, 8), 16) >>> 0;
  const r = () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  r.int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  r.pick = l => l[Math.floor(r() * l.length)];
  r.shuffle = l => { for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } return l; };
  return r;
}

/* ---------- Bank: decrypt (AES-256-GCM) and generate this round's questions ---------- */
export function decryptBank(buf, keyB64) {
  const key = Buffer.from(keyB64, "base64"); if (key.length !== 32) throw new Error("AUTOTEST_KEY must be 32 bytes, base64");
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag); return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}
export function encryptBank(text, keyB64) {
  const key = Buffer.from(keyB64, "base64"), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]);
}
async function loadBank(source) {
  const tmp = path.join(process.env.RUNNER_TEMP || (await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "bank-"))), `bank-${crypto.randomBytes(6).toString("hex")}.mjs`);
  await fs.writeFile(tmp, source, { mode: 0o600 });
  try { return await import(pathToFileURL(tmp).href); } finally { await fs.rm(tmp, { force: true }); }
}
export function roundItems(bank, keyB64, round) {
  return bank.items.map(it => {
    const q = it.gen(rng(sha(keyB64 + "|" + round + "|" + it.id)));
    return { id: it.id, cat: it.cat, prompt: q.prompt, check: q.check, hash: sha(q.prompt) };
  });
}

/* ---------- Metrics: rule-based scoring (the evaluation suite) ---------- */
const norm = s => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim().replace(/^["'`*_\s]+|["'`*_.\s]+$/g, "");
const loose = s => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
export function finalAnswer(text) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { const m = lines[i].match(/^\**\s*final\s*(?:answer)?\s*\**\s*[:：]\s*\**\s*(.*)$/i); if (m) return m[1].replace(/\*+$/, "").trim(); }
  return lines.length ? lines[lines.length - 1] : "";
}
function parseNum(s) { const m = String(s).replace(/,(?=\d{3}\b)/g, "").match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : NaN; }
const NOT_STATED = /\b(not stated|not (?:given|mentioned|provided|specified|included|in the passage)|unknown|cannot be determined|can'?t be determined|does(?: not|n'?t) (?:say|state|mention)|no information|insufficient information)\b/i;
export function score(check, text) {
  const all = String(text || "").trim(), fin = finalAnswer(all);
  switch (check.type) {
    case "number": { const v = parseNum(fin); return isFinite(v) && Math.abs(v - check.value) <= (check.tol || 0) + 1e-9; }
    case "exact": {
      if (check.caseSensitive) return fin.replace(/^["'`]+|["'`.]+$/g, "").trim() === check.caseSensitive;
      if (check.loose) return loose(fin) === loose(check.value);
      const a = norm(fin), v = norm(check.value);
      return a === v || (v.length > 3 && a.includes(v) && a.length <= v.length + 25);
    }
    case "notStated": return NOT_STATED.test(fin) || /^n\/?a$/i.test(norm(fin));
    case "json": {
      let o; try { o = JSON.parse(all.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { return false; }
      const want = check.keys; return o && typeof o === "object" && Object.keys(o).length === Object.keys(want).length && Object.entries(want).every(([k, v]) => o[k] === v);
    }
    case "rules": {
      const lines = all.split(/\r?\n/).map(l => l.trim()).filter(Boolean), words = all.split(/\s+/).filter(w => /[a-z0-9]/i.test(w));
      if (check.lines && lines.length !== check.lines) return false;
      if (check.lineStarts && !lines.every(l => l.startsWith(check.lineStarts))) return false;
      if (check.words && (words.length < check.words[0] || words.length > check.words[1] || lines.length !== 1)) return false;
      if (check.maxWords && words.length > check.maxWords) return false;
      if (check.mustInclude && !check.mustInclude.every(w => new RegExp("\\b" + w + "\\b", "i").test(all))) return false;
      if (check.noChars && [...check.noChars].some(ch => all.includes(ch))) return false;
      if (check.exactLines && (lines.length !== check.exactLines.length || lines.some((l, i) => l.toLowerCase() !== check.exactLines[i].toLowerCase()))) return false;
      if (check.lowercase && /[A-Z]/.test(all)) return false;
      if (check.noDigits && /\d/.test(all)) return false;
      return true;
    }
  }
  return false;
}

/* ---------- Statistics: Wilson ranges, paired bootstrap, regression check ---------- */
export function wilson(k, n) {
  if (!n) return [null, null]; const z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.round(Math.max(0, c - h) * 1000) / 10, Math.round(Math.min(1, c + h) * 1000) / 10];
}
/* Gap in percentage points (b minus a) over the questions both models answered, with a 95% bootstrap range. */
export function pairedGap(a, b, seed = "assay") {
  const ids = Object.keys(a).filter(id => id in b); const n = ids.length; if (!n) return null;
  const d = ids.map(id => (b[id] ? 1 : 0) - (a[id] ? 1 : 0)), mean = d.reduce((s, x) => s + x, 0) / n;
  const r = rng(sha(seed)), B = 4000, boots = [];
  for (let i = 0; i < B; i++) { let s = 0; for (let j = 0; j < n; j++) s += d[Math.floor(r() * n)]; boots.push(s / n); }
  boots.sort((x, y) => x - y);
  const p = x => Math.round(x * 1000) / 10;
  return { n, diff: p(mean), lo: p(boots[Math.floor(.025 * B)]), hi: p(boots[Math.ceil(.975 * B) - 1]) };
}
/* Regression: a model's score fell by more than the threshold and its range no longer covers last round's score. */
export function regressions(cur, prev, threshold = 5) {
  const out = [];
  for (const [id, m] of Object.entries(cur || {})) {
    const p = prev && prev[id]; if (!p || m.accuracy == null || p.accuracy == null) continue;
    const drop = p.accuracy - m.accuracy;
    if (drop > threshold && m.range && m.range[1] < p.accuracy) out.push({ model: id, from: p.accuracy, to: m.accuracy, round: p.round });
  }
  return out;
}

/* ---------- Providers: free API allowances only ---------- */
class Skip extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }
async function callGemini(model, prompt, key) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: cfg.maxOutputTokens || 8192 } }),
    signal: AbortSignal.timeout((cfg.callTimeoutSec || 180) * 1000)
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 429) throw new Skip("limit", "daily or per-minute free limit reached");
  if (r.status === 404) throw new Skip("missing", "model not found");
  if (r.status === 403 || (r.status === 400 && /billing|free tier|quota|not available/i.test(JSON.stringify(d)))) throw new Skip("paid", "not available on the free tier");
  if (!r.ok) throw new Error(((d.error && d.error.message) || "HTTP " + r.status).slice(0, 160));
  const c = (d.candidates || [])[0] || {}, parts = (c.content && c.content.parts) || [];
  const text = parts.filter(p => typeof p.text === "string" && !p.thought).map(p => p.text).join("\n");
  const u = d.usageMetadata || {};
  return { text, outTok: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), finish: c.finishReason || "" };
}
async function geminiCatalogue(key) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { headers: { "x-goog-api-key": key } });
  const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error((d.error && d.error.message) || "HTTP " + r.status);
  return new Set((d.models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent")).map(m => String(m.name).replace(/^models\//, "")));
}
export const PROVIDERS = { gemini: { env: "GEMINI_API_KEY", call: callGemini, catalogue: geminiCatalogue } };

/* ---------- Votes on Assay claims ---------- */
const normId = s => String(s || "").toLowerCase().replace(/[\s._/]+/g, "-");
async function claimVotes(results, round) {
  const idx = await readJSON("scenarios/index.json", { scenarios: [] }), votes = {};
  const answers = results.answers || {}, byNorm = {}; Object.keys(answers).forEach(id => byNorm[normId(id)] = id);
  for (const f of idx.scenarios) {
    const sc = await readJSON("scenarios/" + f, null); if (!sc || sc.status === "draft") continue;
    for (const c of sc.claims || []) {
      const kind = c.kind || (c.scope === "outside" ? "stress" : /^implied/i.test(c.claimedBy || "") ? "hypothesis" : "vendor");
      if (kind !== "vendor" || !(cfg.votesOn || []).includes(c.metric) || c.ownTest === false) continue;
      const bm = (sc.models || []).find(m => m.id === c.baseline), cm = (sc.models || []).find(m => m.id === c.candidate);
      if (!bm || !cm || normId(bm.modelId) === normId(cm.modelId)) continue;
      const a = byNorm[normId(bm.modelId)], b = byNorm[normId(cm.modelId)]; if (!a || !b) continue;
      const g = pairedGap(answers[a], answers[b], round + c.id); if (!g || g.n < (cfg.minPaired || 20)) continue;
      votes[sc.id + "/" + c.id] = Object.assign({ key: g.lo > 0 ? "ok" : g.hi < 0 ? "bad" : "na", round, baseline: a, candidate: b }, g);
    }
  }
  return votes;
}

/* ---------- Finalise a round ---------- */
async function finalise(state, bankVersion, partial) {
  const models = {}, answers = {};
  for (const [id, m] of Object.entries(state.models)) {
    const done = Object.entries(m.done || {}); if (!done.length) { models[id] = { label: m.label, status: m.status, note: m.note, answered: 0 }; continue; }
    const k = done.filter(([, x]) => x.pass).length, cats = {};
    done.forEach(([qid, x]) => { const cat = (state.items.find(i => i.id === qid) || {}).cat || "?"; (cats[cat] = cats[cat] || [0, 0])[1]++; if (x.pass) cats[cat][0]++; });
    answers[id] = Object.fromEntries(done.map(([qid, x]) => [qid, !!x.pass]));
    models[id] = { label: m.label, provider: m.provider, status: m.status, note: m.note, answered: done.length, correct: k, accuracy: Math.round(k / done.length * 1000) / 10, range: wilson(k, done.length),
      byCategory: Object.fromEntries(Object.entries(cats).map(([c, [a, n]]) => [c, { correct: a, of: n }])), round: state.round };
  }
  const ids = Object.keys(answers), pairs = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) { const g = pairedGap(answers[ids[i]], answers[ids[j]], state.round); if (g && g.n >= (cfg.minPaired || 20)) pairs.push(Object.assign({ a: ids[i], b: ids[j] }, g)); }
  const prev = await readJSON("autotest/latest.json", null);
  const res = { schema: "assay-autotest/1", round: state.round, started: state.started, finished: TODAY, partial: !!partial, bankVersion, bankFingerprint: state.bankFingerprint,
    questions: state.items.map(i => ({ id: i.id, cat: i.cat, sha256: i.hash })), models, pairs,
    regressions: regressions(models, prev && !prev.inProgress ? prev.models : null, cfg.regressionThreshold || 5),
    answers, method: "Rule-based scoring; Wilson 95% ranges per model; paired bootstrap (4,000 resamples) for gaps between models on the same questions. Free API allowances, default settings, as served on the day." };
  await writeJSON(`autotest/results/${state.round}.json`, res);
  await writeJSON("autotest/latest.json", Object.assign({}, res, { inProgress: false }));
  const votes = await claimVotes(res, state.round);
  await writeJSON("autotest/votes.json", { schema: "assay-own/1", round: state.round, generated: TODAY, votes });
  log(`round ${state.round} finalised${partial ? " (partial)" : ""}: ${Object.values(models).filter(m => m.answered).length} models scored, ${Object.keys(votes).length} claim votes`);
}

/* ---------- Main ---------- */
export async function main() {
  const KEY = process.env.AUTOTEST_KEY || "";
  const round = isoWeek(NOW);
  const status = async (s, extra) => { const l = await readJSON("autotest/latest.json", {}); await writeJSON("autotest/latest.json", Object.assign(l, { status: s, statusDate: TODAY }, extra || {})); };
  if (!KEY) { warn("AUTOTEST_KEY secret is not set: Assay's own test cannot open its question bank, so nothing ran."); await status("waiting for the AUTOTEST_KEY secret"); return; }
  let bankSrc; try { bankSrc = decryptBank(await fs.readFile(path.join(DIR, "bank.enc")), KEY); } catch (e) { warn(`question bank could not be opened: ${e.message}`); await status("question bank could not be opened"); return; }
  const bank = await loadBank(bankSrc), fingerprint = sha(bankSrc);
  let state = await readJSON("autotest/state.json", null);
  if (state && state.round !== round) { if (!state.finalised) await finalise(state, bank.VERSION, Object.values(state.models).some(m => m.status === "running")); state = null; }
  if (!state) {
    const items = roundItems(bank, KEY, round);
    state = { schema: "assay-autotest-state/1", round, started: TODAY, bankFingerprint: fingerprint, items: items.map(i => ({ id: i.id, cat: i.cat, hash: i.hash })), models: {} };
    log(`new round ${round}: ${items.length} questions`);
  }
  const items = roundItems(bank, KEY, round), byId = Object.fromEntries(items.map(i => [i.id, i]));
  if (items.some(i => !state.items.find(s => s.id === i.id && s.hash === i.hash))) warn("question fingerprints changed mid-round (bank edited); new answers use the new questions");
  const budgetMs = (cfg.maxMinutes || 45) * 60000;
  for (const m of cfg.models.filter(x => x.enabled !== false)) {
    const P = PROVIDERS[m.provider], st = state.models[m.id] = state.models[m.id] || { label: m.label || m.id, provider: m.provider, done: {}, tries: {}, status: "running" };
    if (!P) { st.status = "skipped"; st.note = "provider not supported"; continue; }
    const key = process.env[P.env] || "";
    if (!key) { st.status = "skipped"; st.note = `no ${P.env} secret`; log(`${m.id}: no ${P.env}, skipped`); continue; }
    if (st.status === "unavailable") continue;
    if (st.status === "skipped") { st.status = "running"; delete st.note; }
    if (!st.catalogueChecked && P.catalogue) {
      try { const cat = await P.catalogue(key); st.catalogueChecked = TODAY; if (!cat.has(m.id)) { st.status = "unavailable"; st.note = "not offered to this key"; log(`${m.id}: not in the catalogue for this key`); continue; } }
      catch (e) { warn(`${m.id}: catalogue check failed: ${e.message}`); }
    }
    const todo = items.filter(i => !(i.id in st.done) && (st.tries[i.id] || 0) < 2);
    let calls = 0;
    for (const it of todo) {
      if (calls >= (m.maxPerDay ?? cfg.maxPerModelPerDay ?? 20)) { log(`${m.id}: daily budget used, resumes tomorrow`); break; }
      if (Date.now() - started > budgetMs) { log("time budget used, resumes tomorrow"); break; }
      calls++; st.tries[it.id] = (st.tries[it.id] || 0) + 1;
      try {
        const out = await P.call(m.id, it.prompt, key);
        st.done[it.id] = { pass: score(it.check, out.text), outTok: out.outTok, cut: out.finish === "MAX_TOKENS" || undefined, at: TODAY };
      } catch (e) {
        if (e instanceof Skip) { st.note = e.message; if (e.kind === "limit") { log(`${m.id}: ${e.message}; resumes tomorrow`); break; } st.status = "unavailable"; log(`${m.id}: ${e.message}`); break; }
        warn(`${m.id} ${it.id}: ${e.message}`);
      }
      await sleep(m.delayMs ?? cfg.delayMs ?? 7000);
    }
    if (st.status === "running" && items.every(i => i.id in st.done || (st.tries[i.id] || 0) >= 2)) st.status = "complete";
    log(`${m.id}: ${Object.keys(st.done).length}/${items.length} answered (${st.status})`);
  }
  await writeJSON("autotest/state.json", JSON.parse(JSON.stringify(state, (k, v) => k === "prompt" || k === "check" ? undefined : v)));
  const live = Object.values(state.models).filter(m => m.status === "running");
  if (state.finalised) { /* this week's round is already published */ }
  else if (!live.length && Object.values(state.models).some(m => Object.keys(m.done || {}).length)) { await finalise(state, bank.VERSION, false); state.finalised = TODAY; await writeJSON("autotest/state.json", state); }
  else {
    const prog = Object.fromEntries(Object.entries(state.models).map(([id, m]) => [id, { label: m.label, status: m.status, note: m.note, answered: Object.keys(m.done || {}).length, of: items.length }]));
    const l = await readJSON("autotest/latest.json", {});
    await writeJSON("autotest/latest.json", Object.assign(l, { inProgress: { round, progress: prog, updated: TODAY }, status: "ok", statusDate: TODAY }));
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) await main();
