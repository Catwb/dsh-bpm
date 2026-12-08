#!/usr/bin/env node
/**
 * Syntax-check the inline script of a generated preview page.
 *
 * Rationale: a single duplicate identifier silently kills the whole IIFE, and
 * the page then renders as an empty box with no error visible to the user.
 * Checking here costs nothing and catches that class of bug before hand-off.
 *
 * Read the file with node's own utf8 decoder — routing it through PowerShell
 * mangles CJK and produces false syntax errors.
 *
 * Usage: node tools/check-html.mjs <page.html>
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/check-html.mjs <page.html>');
  process.exit(2);
}

const html = fs.readFileSync(file, 'utf8');
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (!blocks.length) {
  console.error('no inline <script> block found');
  process.exit(1);
}

let bad = 0;
blocks.forEach((b, i) => {
  const js = b[1];
  try {
    // Parse only. new Function compiles without executing.
    new Function(js);
    console.log(`block ${i + 1}: syntax OK (${js.length} chars)`);
  } catch (e) {
    bad++;
    console.error(`block ${i + 1}: SYNTAX ERROR — ${e.message}`);
  }
});

// Sanity: the payload must be valid JSON, or the page has no data.
const payload = html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/);
if (payload) {
  try {
    const d = JSON.parse(payload[1]);
    console.log(`payload: OK (keys: ${Object.keys(d).join(', ')})`);
  } catch (e) {
    bad++;
    console.error(`payload: INVALID JSON — ${e.message}`);
  }
} else {
  console.warn('payload: not found');
}

process.exit(bad ? 1 : 0);
