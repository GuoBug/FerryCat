#!/usr/bin/env node
/**
 * Reference `--exec-file` / daemon handler for ADR-0007 `write_mode: "proposal"` contracts.
 *
 * Input  : the claimed contract JSON on stdin (with `write_mode: "proposal"`).
 * Output : one single-line `ferrycat_delivery` JSON envelope carrying `result_summary` and
 *          `proposed_patch` (a valid unified git diff <= 512KB with `a/` & `b/` prefixes).
 *
 * Invariant: NEVER modify pointer files on disk in proposal mode — FerryCat verifies that
 * on-disk files still match the dispatch SHA-256 baseline at fulfill time, and applies the
 * patch later only when the requester calls `apply_contract_patch` / `ferrycat-cli apply`.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function main() {
  const raw = fs.readFileSync(0, 'utf8');
  if (!raw.trim()) {
    console.error('proposal-handler: no contract payload on stdin');
    process.exit(1);
  }
  const contract = JSON.parse(raw);
  const root = process.env.FERRYCAT_WORKSPACE_ROOT || contract.workspace_root;
  console.log(`proposal-handler: building unified diff for ${contract.contract_id}`);

  const blocks = [];
  let replacements = 0;

  for (const pointer of contract.pointers || []) {
    const relPath = pointer.path.replace(/\\/g, '/');
    const absPath = path.resolve(root, pointer.path);
    const lines = fs.readFileSync(absPath, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/(^|[^=!<>])={2}([^=]|$)/.test(line)) {
        const fixed = line.replace(/(^|[^=!<>])={2}([^=]|$)/, '$1===$2');
        const prevLine = i > 0 ? lines[i - 1] : null;
        const nextLine = i + 1 < lines.length ? lines[i + 1] : null;
        const startLine = prevLine !== null ? i : i + 1;
        const count = 1 + (prevLine !== null ? 1 : 0) + (nextLine !== null ? 1 : 0);
        const hunkLines = [
          `diff --git a/${relPath} b/${relPath}`,
          `--- a/${relPath}`,
          `+++ b/${relPath}`,
          `@@ -${startLine},${count} +${startLine},${count} @@`,
        ];
        if (prevLine !== null) hunkLines.push(` ${prevLine}`);
        hunkLines.push(`-${line}`);
        hunkLines.push(`+${fixed}`);
        if (nextLine !== null) hunkLines.push(` ${nextLine}`);
        hunkLines.push('');
        blocks.push(hunkLines.join('\n'));
        replacements += 1;
      }
    }
  }

  if (blocks.length === 0) {
    console.error('proposal-handler: no loose-equality lines found to propose a patch for');
    process.exit(1);
  }

  const delivery = {
    ferrycat_delivery: {
      result_summary: `Generated zero-write unified diff with ${replacements} strict-equality fix(es).`,
      proposed_patch: blocks.join(''),
    },
  };
  process.stdout.write(`${JSON.stringify(delivery)}\n`);
}

main();
