#!/usr/bin/env node
/**
 * Docstring coverage gate for this package.
 *
 * Thin launcher over the published fleet analyzer `pm-ops/docstrings`: it runs
 * the analyzer over this package's sources and exits non-zero when any
 * declaration lacks a real JSDoc block, so the gate drops into `release:check`
 * and CI unchanged. Every documentation rule lives in the analyzer; this
 * script only wires its report to the process streams and exit code.
 *
 * @example
 * ```bash
 * node scripts/docstring-gate.ts [repository-root]
 * ```
 */

import { analyzeDocstringCoverage } from "pm-ops/docstrings";

import { commandRoot, isMainInvocation } from "./main-invocation.ts";

/** Print the documentation verdict and return its exit code. */
function runDocstringGate(root: string): number {
  const report = analyzeDocstringCoverage({ root });
  if (report.violations.length > 0) {
    const findings = report.violations
      .map(violation => `${violation.file}:${violation.line} ${violation.symbol} — ${violation.reason}`)
      .join("\n");
    console.error(`docstring-gate: ${report.violations.length} violation(s) across ${report.files_scanned} file(s):\n${findings}`);
    return 1;
  }
  console.log(`docstring-gate: ${report.files_scanned} file(s), ${report.declarations_checked} declaration(s) documented.`);
  return 0;
}

if (isMainInvocation(process.argv, import.meta.url)) {
  const root = commandRoot(process.argv[2]);
  if (root !== undefined) process.exitCode = runDocstringGate(root);
}
