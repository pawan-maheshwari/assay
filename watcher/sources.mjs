// Assay cross-source feed. Free: no API keys, open data only.
// Reads independent measurements that Assay can fetch automatically and lawfully every day,
// and turns them into direction checks for the claims they cover. The checks are written to
// watch/cross-sources.json; index.html and the World of AI page read that file, so a claim whose
// sources disagree beyond noise is stamped Split, and a claim that only quoted its own checker
// (for example an Artificial Analysis index claim checked against Artificial Analysis) is scored
// once a different publisher confirms the direction.
//
// Feeds
// - Epoch AI Benchmarking Hub, https://epoch.ai/data/benchmark_data.zip, CC BY 4.0
//   (credit: Epoch AI). Used for the Epoch Capabilities Index (ECI), a cross-benchmark capability
//   score, and for Epoch's own runs of GPQA Diamond, SWE-bench Verified, FrontierMath and SimpleQA
//   Verified when a claim names one of those benchmarks.
// A feed that fails keeps the last good checks, dated, so one bad day never wipes a verdict.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const UA = { "user-agent": "assay-watch (+https://world-of-ai.co.in/assay.html)" };
export const EPOCH_ZIP = "https://epoch.ai/data/benchmark_data.zip";
const EPOCH_PAGE = "https://epoch.ai/benchmarks";

/* Benchmarks Epoch runs itself: claim text pattern -> file and score column. */
const EPOCH_RUNS = [
  { re: /\bGPQA[ -]Diamond\b/i, file: "gpqa_diamond.csv", label: "GPQA Diamond (Epoch AI's own run)" },
  { re: /\bSWE-bench Verified\b/i, file: "swe_bench_verified.csv", label: "SWE-bench Verified (Epoch AI's own run)" },
  { re: /\bFrontierMath\b/i, file: "frontiermath_tiers_1_3_v2.csv", label: "FrontierMath tiers 1-3 (Epoch AI's own run)" },
  { re: /\bSimpleQA Verified\b/i, file: "simpleqa_verified.csv", label: "SimpleQA Verified (Epoch AI's own run)" }
];

/* RFC 4180 CSV to objects keyed by the header row. */
export function parseCSV(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const head = (rows.shift() || []).map(h => h.trim());
  return rows.filter(r => r.some(x => x.trim() !== "")).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}
const num = s => { const n = Number(String(s ?? "").replace(/[%,$\s]/g, "")); return s !== "" && s != null && isFinite(n) ? n : null; };
/* Model ids compared without case, dots, underscores or spaces; a trailing effort suffix is split off. */
export function normId(s) { return String(s || "").toLowerCase().trim().replace(/[\s._/]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, ""); }
export function splitVersion(v) {
  const t = String(v || "").trim(), u = t.lastIndexOf("_");
  if (u > 0) { const suf = t.slice(u + 1).toLowerCase(); if (/^(minimal|low|medium|high|xhigh|max|none|unknown|\d+k)$/.test(suf)) return { base: normId(t.slice(0, u)), effort: suf }; }
  return { base: normId(t), effort: null };
}
const effortOf = m => { const e = m && m.extraBody && ((m.extraBody.output_config && m.extraBody.output_config.effort) || m.extraBody.reasoning_effort || (m.extraBody.reasoning && m.extraBody.reasoning.effort)); return e ? String(e).toLowerCase() : null; };

/* ECI rows -> Map(normalized id -> {score, lo, hi, name, date}). Ambiguous ids (two different rows) are dropped. */
export function eciIndex(eciRows, metaRows) {
  const groups = new Map();
  for (const r of metaRows || []) { const g = r.model_group, v = r.model_version; if (!g || !v) continue; const b = splitVersion(v).base; (groups.get(g) || groups.set(g, new Set()).get(g)).add(b); }
  const out = new Map(), clash = new Set();
  for (const r of eciRows) {
    const score = num(r.eci); if (score === null || !r.Model) continue;
    const rec = { score, lo: num(r.eci_ci_low), hi: num(r.eci_ci_high), name: r["Display name"] || r.Model, date: r.date || "" };
    const ids = new Set([normId(r.Model), normId(r["Display name"]), ...(groups.get(r.Model) || [])].filter(Boolean));
    for (const id of ids) { const prev = out.get(id); if (prev && prev.name !== rec.name) clash.add(id); else out.set(id, rec); }
  }
  clash.forEach(id => out.delete(id));
  return out;
}
/* Epoch-run rows -> Map("base|effort" -> {score, stderr}) plus Map(base -> rows). */
export function runIndex(rows) {
  const exact = new Map(), byBase = new Map();
  for (const r of rows) {
    const s = num(r["Best score (across scorers)"]); if (s === null || !r["Model version"]) continue;
    const { base, effort } = splitVersion(r["Model version"]);
    const rec = { score: s > 1.0001 ? s : s * 100, stderr: num(r.stderr), version: r["Model version"] };
    if (rec.stderr !== null && rec.stderr <= 1) rec.stderr *= 100;
    exact.set(base + "|" + (effort || ""), rec); (byBase.get(base) || byBase.set(base, []).get(base)).push(rec);
  }
  return { exact, byBase };
}
function pickRun(ix, model) {
  const base = normId(model.modelId), e = effortOf(model);
  if (e && ix.exact.has(base + "|" + e)) return ix.exact.get(base + "|" + e);
  const all = ix.byBase.get(base) || [];
  return all.length === 1 ? all[0] : null;
}
/* Direction vote from two scores with uncertainty. higherIsClaim: the claim says candidate > baseline. */
function directionVote(b, c, bLo, bHi, cLo, cHi, tol) {
  if ([bLo, bHi, cLo, cHi].every(x => x !== null && isFinite(x))) return cLo > bHi ? "ok" : cHi < bLo ? "bad" : "na";
  const d = c - b; return d > tol ? "ok" : d < -tol ? "bad" : "na";
}
const r1 = x => Math.round(x * 10) / 10;

/* Which claims a feed may speak to. ECI checks general-capability index claims only. */
export function eciEligible(sc, c, A) {
  if (c.metric !== "index_points") return false;
  if (c.autoCheck === false) return false;
  const t = (c.text || "") + " " + ((c.ref && c.ref.unit) || "");
  return c.autoCheck === "eci" || /intelligence index/i.test(t) || (A && A.restatesSource && A.restatesSource(sc, c));
}

export function buildChecks({ scenarios, eci, runs, A, today }) {
  const checks = {}, unmatched = [];
  for (const sc of scenarios) {
    if (sc.status === "draft") continue;
    const mod = id => (sc.models || []).find(m => m.id === id);
    for (const c of sc.claims || []) {
      const key = sc.id + "/" + c.id, bm = mod(c.baseline), cm = mod(c.candidate);
      if (!bm || !cm) continue;
      const list = [];
      if (eci && eciEligible(sc, c, A)) {
        const b = eci.get(normId(bm.modelId)), k = eci.get(normId(cm.modelId));
        if (normId(bm.modelId) === normId(cm.modelId)) { /* same model at two settings: ECI can't separate them */ }
        else if (b && k) {
          const vote = directionVote(b.score, k.score, b.lo, b.hi, k.lo, k.hi, 2);
          list.push({ publisher: "Epoch AI", label: "Epoch Capabilities Index", url: EPOCH_PAGE, date: today, key: vote, baseline: b.score, candidate: k.score,
            note: `Epoch Capabilities Index: ${k.name} ${r1(k.score)} against ${b.name} ${r1(b.score)}. ${vote === "ok" ? "It points the claim's way beyond Epoch's 95% ranges." : vote === "bad" ? "It points against the claim beyond Epoch's 95% ranges." : "The 95% ranges overlap, so it can't confirm or refute the order."} A different scale, so only the direction is checked. Data: Epoch AI, CC BY.` });
        } else unmatched.push({ key, feed: "eci", missing: [!b && bm.modelId, !k && cm.modelId].filter(Boolean) });
      }
      if (runs && c.metric === "accuracy") {
        for (const R of EPOCH_RUNS) {
          if (!R.re.test(c.text || "") || !runs[R.file]) continue;
          const b = pickRun(runs[R.file], bm), k = pickRun(runs[R.file], cm);
          if (!b || !k) { unmatched.push({ key, feed: R.file, missing: [!b && bm.modelId, !k && cm.modelId].filter(Boolean) }); continue; }
          const se = Math.hypot(b.stderr || 0, k.stderr || 0), tol = se ? r1(1.96 * se) : 2;
          const vote = directionVote(b.score, k.score, null, null, null, null, tol);
          list.push({ publisher: "Epoch AI", label: R.label, url: EPOCH_PAGE, date: today, key: vote, baseline: r1(b.score), candidate: r1(k.score),
            note: `${R.label}: ${r1(k.score)}% against ${r1(b.score)}%. ${vote === "ok" ? "It points the claim's way" : vote === "bad" ? "It points against the claim" : "The gap is inside noise"} (±${tol} points). Only the direction is checked, because Epoch's settings can differ from the lab's. Data: Epoch AI, CC BY.` });
        }
      }
      if (list.length) checks[key] = list;
    }
  }
  return { checks, unmatched };
}

async function readEpoch(log) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "epoch-"));
  const zip = path.join(dir, "data.zip");
  if (process.env.ASSAY_EPOCH_ZIP_FILE) await fs.copyFile(process.env.ASSAY_EPOCH_ZIP_FILE, zip); // local testing only
  else {
    const r = await fetch(EPOCH_ZIP, { headers: UA, redirect: "follow" });
    if (!r.ok) throw new Error(`Epoch download HTTP ${r.status}`);
    await fs.writeFile(zip, Buffer.from(await r.arrayBuffer()));
  }
  execFileSync("unzip", ["-q", "-o", zip, "-d", dir]);
  /* Find files by name anywhere in the archive: the folder layout has changed before. */
  const files = new Map();
  const walk = async d => { for (const e of await fs.readdir(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) await walk(p); else if (e.name.endsWith(".csv")) files.set(e.name, p); } };
  await walk(dir);
  const read = async n => files.has(n) ? parseCSV(await fs.readFile(files.get(n), "utf8")) : null;
  const eciRows = await read("eci_scores.csv"), meta = await read("model_metadata.csv");
  if (!eciRows) throw new Error("eci_scores.csv not found in the Epoch archive");
  const runs = {};
  for (const R of EPOCH_RUNS) { const rows = await read(R.file); if (rows) runs[R.file] = runIndex(rows); }
  log(`epoch: ${eciRows.length} ECI rows, ${Object.keys(runs).length} benchmark files`);
  return { eci: eciIndex(eciRows, meta), runs };
}

export async function updateCrossSources({ A, ROOT, TODAY, log }) {
  const file = path.join(ROOT, "watch/cross-sources.json");
  let prev; try { prev = JSON.parse(await fs.readFile(file, "utf8")); } catch { prev = null; }
  const out = { schema: "assay-cross/1", generated: TODAY, feeds: {}, checks: {}, unmatched: [] };
  try {
    const { eci, runs } = await readEpoch(log);
    const { checks, unmatched } = buildChecks({ scenarios: A.scenarios(), eci, runs, A, today: TODAY });
    out.feeds.epoch = { status: "ok", url: EPOCH_ZIP, license: "CC BY 4.0, Epoch AI", read: TODAY, models: eci.size };
    out.checks = checks; out.unmatched = unmatched;
  } catch (err) {
    log(`epoch feed failed, keeping the last good checks: ${err.message || err}`);
    out.feeds.epoch = { status: "error", url: EPOCH_ZIP, error: String(err.message || err).slice(0, 160), lastGood: prev && prev.feeds && prev.feeds.epoch && (prev.feeds.epoch.lastGood || prev.feeds.epoch.read) || null };
    out.checks = (prev && prev.checks) || {}; out.unmatched = (prev && prev.unmatched) || [];
  }
  const same = prev && JSON.stringify(Object.assign({}, prev, { generated: null, feeds: null })) === JSON.stringify(Object.assign({}, out, { generated: null, feeds: null })) && JSON.stringify(prev.feeds && prev.feeds.epoch && prev.feeds.epoch.status) === JSON.stringify(out.feeds.epoch.status);
  if (!same) await fs.writeFile(file, JSON.stringify(out, null, 2));
  const n = Object.values(out.checks).reduce((s, l) => s + l.length, 0);
  log(`cross-sources: ${n} automatic checks on ${Object.keys(out.checks).length} claims, ${out.unmatched.length} claims without a model match`);
  return out;
}
