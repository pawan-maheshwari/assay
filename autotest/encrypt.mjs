#!/usr/bin/env node
// Encrypts the private question bank for the repo: node autotest/encrypt.mjs <bank.mjs> <key-file>
// The key file holds the same base64 value as the AUTOTEST_KEY repository secret.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encryptBank, decryptBank } from "./run.mjs";
const [src, keyFile] = process.argv.slice(2);
if (!src || !keyFile) { console.error("usage: node autotest/encrypt.mjs <bank.mjs> <key-file>"); process.exit(1); }
const key = (await fs.readFile(keyFile, "utf8")).trim(), text = await fs.readFile(src, "utf8");
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "bank.enc"), buf = encryptBank(text, key);
if (decryptBank(buf, key) !== text) throw new Error("round trip failed");
await fs.writeFile(out, buf); console.log(`wrote ${out} (${buf.length} bytes)`);
