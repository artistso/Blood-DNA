# Arena parser checkpoints — 2026-12-28

This is a small test/tooling-only layer on the TypeScript frontend. **It does not implement or prove type checking, ownership/effects, C emission, linking, execution, or Android compilation.**

## Avoid reset/recreation loops

1. Before edits: `git status --short`; record `git rev-parse HEAD` and current remote head. Fetch without overwriting your work. Save uncommitted changes in a WIP branch/commit or patch under workspace storage; never use a destructive reset to recover.
2. Preserve fixtures, tests and this harness in version control. `tmp/` is for generated reports only. If the sandbox resets, retrieve the verified remote commit and restore dependencies from the lock. Do not repeatedly re-scan the entire source tree.
3. Work one diagnostic group at a time. Reproduce with a minimal **complete** source file and a targeted AST assertion, plus a negative test. Keep effects and ownership annotations in the AST: accepting tokens and discarding semantics is regression, not progress.
4. At the boundary: run one typecheck/test/build and one pinned corpus measurement. Compare with the previous report; commit/push the agent's isolated branch only. Never main.
5. Record a compact checkpoint: source commit, corpus revision, exact counts, first diagnostic/example, tests, next small blocker, and links. Stop if quota/tool capability expires; no looping or evasion.

## Reproducible local command (Node 24.24.0)

```sh
npm ci --no-audit --no-fund
npm run check && npm test && npm run build
# First run only (new directory; don't overwrite an existing checkout):
git clone --branch v0.0.24 --depth 1 https://github.com/anomalyco/blood.git .blood-corpus
git -C .blood-corpus rev-parse HEAD
# Expected: 41b020de0f8213cccfbd1d538d937ca0eb4b9c1a
node scripts/conformance/corpus-smoke.mjs
# Focus on one exact tracked pathname:
# node scripts/conformance/corpus-smoke.mjs --file path/to/file.blood
# Compare after saving prior full report outside tmp:
# node scripts/conformance/corpus-smoke.mjs --baseline /path/to/previous-report.json
```

Corpus: Anomaly Blood release **v0.0.24**, commit [41b020d](https://github.com/anomalyco/blood/tree/41b020de0f8213cccfbd1d538d937ca0eb4b9c1a), exactly **6,248 tracked regular .blood files** (verified Git tree). This is a new explicit baseline; an unpinned 6,268-file run is not directly comparable. The harness enumerates all tracked files in lexical order, verifies each blob, parses the whole file through the public parser, checks the final root cursor reached actual byte EOF, and reports each file's status and first diagnostic in deterministic groups. Ordinary syntax rejection remains visible; crashes/timeouts fail the run, not silently skip. No upstream code is executed. An ordinary accepted corpus file may still be semantically incorrect or deliberately invalid; this is parser acceptance, not compatibility or correctness.

`tmp/conformance.json` keeps every path, counts, groups, parser commit and corpus commit. Compare a previous report only when its exact corpus/scope/path list matches. Accepted→rejected paths fail the optional comparison, even if aggregate counts improve.

CI is bounded and only auto-runs on the isolated checkpoint branch. The baseline corpus, Anomaly's Blood code and its upstream MIT license remain in their own checkout: [upstream license](https://github.com/anomalyco/blood/blob/41b020de0f8213cccfbd1d538d937ca0eb4b9c1a/LICENSE). Blood-DNA is the independent frontend, not the upstream compiler. Credit Anomaly and Kit Langton; retain upstream notices if material is redistributed.

### Known AST-contract mismatch

The first fixture run found arithmetic emits the raw operator spelling `"+"` but the declared `BinOp` union says `"add"`. The checkpoint suite retains that exact mismatch as one **expected-failure** sentinel; it is not an AST-contract pass. Fix the parser or its schema deliberately in the Arena implementation branch, then remove the `.fails` annotation. Tooling branch does not modify parser source.
