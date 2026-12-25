// Assay evidence archive and re-check queue. Free: no API keys.
// 1. Archive: keeps watch/evidence-archive.json, one entry per source URL used by a reviewed
//    scenario, with the nearest Internet Archive (Wayback Machine) snapshot. Sources with no
//    snapshot are sent to the Wayback Machine's public "Save Page Now" endpoint, a few per run,
//    so launch-day pages that later change can still be checked against what Assay read.
// 2. Queue: writes watch/recheck-queue.json, the claims that still need a person: no independent
//    data yet, sources that disagree (Split), too close to call, cleared verdicts awaiting a second check, flagged verdicts and drafts.
import fs from "node:fs/promises";
import path from "node:path";

const UA = { "user-agent": "assay-watch (+https://world-of-ai.co.in/assay.html)" };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ymd = d => String(d || "").replace(/-/g, "").slice(0, 8);

async function nearestSnapshot(url, date) {
  const q = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}${date ? "&timestamp=" + ymd(date) : ""}`;
  const r = await fetch(q, { headers: UA });
  if (!r.ok) throw new Error(`availability HTTP ${r.status}`);
  const j = await r.json(), s = j && j.archived_snapshots && j.archived_snapshots.closest;
  return s && s.available && s.url ? { snapshot: s.url.replace(/^http:/, "https:"), timestamp: s.timestamp } : null;
}
async function requestSave(url) {
  const r = await fetch("https://web.archive.org/save/" + url, { headers: UA, redirect: "manual" });
  const loc = r.headers.get("content-location") || r.headers.get("location") || "";
  const m = loc.match(/\/web\/(\d{14})\//);
  if (m) return { snapshot: `https://web.archive.org/web/${m[1]}/${url}`, timestamp: m[1] };
  if (r.status >= 400) throw new Error(`save HTTP ${r.status}`);
  return null;
}

export async function archiveEvidence({ A, ROOT, TODAY, log, maxSaves = 8, maxLookups = 40 }) {
  const file = path.join(ROOT, "watch/evidence-archive.json");
  let arch; try { arch = JSON.parse(await fs.readFile(file, "utf8")); } catch { arch = { schema: "assay-evidence/1", sources: {} }; }
  const before = JSON.stringify(arch);
  const want = new Map();
  for (const sc of A.scenarios().filter(s => s.status !== "draft"))
    for (const s of sc.sources || []) if (/^https:\/\//.test(s.url || "") && !want.has(s.url)) want.set(s.url, s.date || sc.checked || "");
  let lookups = 0, saves = 0;
  for (const [url, date] of want) {
    const e = arch.sources[url];
    if (e && e.snapshot) continue;
    if (e && e.lastTry === TODAY) continue;
    if (lookups >= maxLookups) break;
    lookups++;
    try {
      let snap = await nearestSnapshot(url, date);
      if (!snap && saves < maxSaves) { saves++; snap = await requestSave(url); await sleep(6000); }
      arch.sources[url] = Object.assign({ sourceDate: date }, e || {}, snap ? { snapshot: snap.snapshot, timestamp: snap.timestamp, archivedOn: TODAY } : {}, { lastTry: TODAY });
    } catch (err) { arch.sources[url] = Object.assign({ sourceDate: date }, e || {}, { lastTry: TODAY, error: String(err.message || err).slice(0, 120) }); }
    await sleep(1200);
  }
  const all = Object.keys(arch.sources).filter(u => want.has(u)), done = all.filter(u => arch.sources[u].snapshot);
  arch.updated = TODAY; arch.coverage = { sources: want.size, archived: done.length };
  const changed = JSON.stringify(Object.assign({}, arch, { updated: null })) !== JSON.stringify(Object.assign({}, JSON.parse(before), { updated: null }));
  if (changed) await fs.writeFile(file, JSON.stringify(arch, null, 2));
  log(`evidence archive: ${done.length} of ${want.size} sources archived (${lookups} looked up, ${saves} save requests)`);
  return { changed, archived: done.length, total: want.size };
}

export async function writeRecheckQueue({ A, ROOT, TODAY, needsReview, drafts }) {
  const q = { schema: "assay-recheck/1", generated: TODAY, noData: [], split: [], tooClose: [], secondCheck: [], needsReview: needsReview.map(x => ({ key: x.key, status: x.status, reasons: x.reasons })), drafts: [] };
  for (const sc of A.scenarios()) {
    if (sc.status === "draft") { q.drafts.push(sc.id); continue; }
    for (const c of sc.claims) {
      const v = A.refVerdict(sc, c), key = sc.id + "/" + c.id, item = { key, claim: c.text };
      if (v.key === "noref") q.noData.push(item);
      else if (v.split) q.split.push(Object.assign(item, { why: v.note }));
      else if (v.key === "na") q.tooClose.push(Object.assign(item, { why: v.note }));
      if (v.key !== "noref" && !(c.secondCheck || sc.secondCheck)) q.secondCheck.push(key);
    }
  }
  (drafts || []).forEach(d => { if (!q.drafts.includes(d)) q.drafts.push(d); });
  const file = path.join(ROOT, "watch/recheck-queue.json");
  let prev = null; try { prev = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
  const same = prev && JSON.stringify(Object.assign({}, prev, { generated: null })) === JSON.stringify(Object.assign({}, q, { generated: null }));
  if (!same) await fs.writeFile(file, JSON.stringify(q, null, 2));
  // Issue body for the workflow (one open issue, kept up to date).
  const list = (t, a, f) => a.length ? `\n### ${t} (${a.length})\n` + a.slice(0, 40).map(f).join("\n") + (a.length > 40 ? `\n- …and ${a.length - 40} more` : "") + "\n" : "";
  const body = `Re-check queue from the Assay watcher, ${TODAY}. Everything here is free to fix: it needs a person and public sources, not API spend.\n`
    + list("No independent data yet: look for a new independent measurement", q.noData, x => `- \`${x.key}\` ${x.claim}`)
    + list("Sources disagree (Split): a third source or Assay's own test may settle it", q.split, x => `- \`${x.key}\` ${x.claim}`)
    + list("Too close to call: a second publisher or a larger sample may settle it", q.tooClose, x => `- \`${x.key}\` ${x.claim}`)
    + list("Flagged for re-review by reuse control", q.needsReview, x => `- \`${x.key}\` (${x.status}) ${x.reasons.join(" ")}`)
    + list("Draft scenarios waiting for review", q.drafts, x => `- \`${x}\``)
    + `\n### Second check pending (${q.secondCheck.length} verdicts)\nA second person re-derives the claimed and reference numbers from the sources without looking at the first answer, then adds \`"secondCheck": {"by": "Name", "date": "YYYY-MM-DD"}\` to the claim (or to the scenario when every claim was checked). Differences go in the claim's \`dispute\` record.\n`;
  await fs.writeFile(path.join(process.env.RUNNER_TEMP || "/tmp", "assay-recheck.md"), body);
  return { changed: !same, q };
}
