# Assay's own test

A small private question bank that Assay puts every week to the models it can reach through free API
allowances. It gives Assay numbers of its own, beside the published measurements it checks claims against.

- **What it asks:** 40 questions written for Assay: 12 maths and reasoning, 10 reading code, 8 facts from a
  passage (3 of them traps the passage can't answer), 5 long-document questions and 5 instructions with
  checkable rules. Every question is a generator, so each weekly round draws fresh numbers, names and documents.
- **How it marks:** by rule only (numbers within a tolerance, exact text, JSON keys, line and word rules).
  No model grades another. Each model gets a Wilson 95% range; gaps between models use a paired bootstrap
  on the questions both answered; a drop of more than 5 points beyond the range is flagged as a regression.
- **What it votes on:** a vendor claim about accuracy or an index, when both models in the claim were tested.
  It only checks the direction of the gap (`autotest/votes.json`), never its size, speed or cost.
- **What stays private:** the bank is encrypted (`bank.enc`, AES-256-GCM) and opened in memory with the
  `AUTOTEST_KEY` secret. Questions and answers are never committed or logged. Published: per-question right or
  wrong, categories, scores, and the SHA-256 fingerprint of every question asked.
- **Cost:** none. Only free allowances; a missing key, a paid-only model or a daily limit skips that model and
  the run carries on the next day.

## Setup (repository secrets)

| Secret | What it is |
| --- | --- |
| `AUTOTEST_KEY` | Opens the question bank. Its value is kept with the plaintext bank, outside the repo. |
| `GEMINI_API_KEY` | A free Google AI Studio API key (no card needed). |

## Files

- `run.mjs` the runner (daily via `.github/workflows/assay-autotest.yaml`), `config.json` the models and limits.
- `state.json` this week's progress, `results/<week>.json` each finished round, `latest.json` the newest.
- `encrypt.mjs` re-encrypts the bank after an edit: `node autotest/encrypt.mjs <bank.mjs> <key-file>`.

## Terms

Gemini API free tier (Unpaid Services): Google may use prompts and answers to improve its products and human
reviewers may read them, so nothing sensitive goes in and questions change every round. The terms have no
clause against benchmarking; they forbid using outputs to build competing models, which Assay doesn't do.
