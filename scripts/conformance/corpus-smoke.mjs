#!/usr/bin/env node
// A parser acceptance measurement, not compiler qualification.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { parseWhole } from "./parse-whole.mjs";

const CORPUS = "41b020de0f8213cccfbd1d538d937ca0eb4b9c1a";
const COUNT = 6248;
const FILE_TIMEOUT_MS = 10000;
const lexicalOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const classify = (kind, code, message) => ({ status: kind, code, message });

async function workerMain() {
  const { SourceFile } = await import("../../dist/common/span.js");
  const { Cursor, parse, ParseRejected } = await import("../../dist/parser/parser.js");
  parentPort.on("message", async ({ root, path, oid }) => {
    try {
      const file = resolve(root, path);
      if (!file.startsWith(root + sep)) throw new Error("path outside corpus");
      const bytes = await readFile(file);
      const hash = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      if (hash !== oid) throw new Error("corpus bytes differ from pinned Git blob");
      // Preserve BOM and reject invalid UTF-8 rather than silently replacing it.
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const source = new SourceFile(path, text);
      const program = parseWhole(source, parse, Cursor);
      parentPort.postMessage({ status: "accepted", items: program.items.length });
    } catch (error) {
      if (error instanceof ParseRejected && error.diags.length) {
        const diagnostic = error.diags[0];
        const phase = diagnostic.code.startsWith("lex.") ? "lex-rejected" : "parse-rejected";
        parentPort.postMessage(classify(phase, diagnostic.code, diagnostic.message));
      } else {
        parentPort.postMessage(classify("internal-error", error.name || "Error", error.message || String(error)));
      }
    }
  });
}

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {
  encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).trim();

function parseArgs(args) {
  const out = { corpus: ".blood-corpus", output: "tmp/conformance.json", baseline: null, file: null };
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    if (!args[i].startsWith("--") || !Object.hasOwn(out, key) || i + 1 >= args.length) {
      throw new Error("Usage: node scripts/conformance/corpus-smoke.mjs [--corpus checkout] [--output report.json] [--file tracked.blood] [--baseline prior.json]");
    }
    out[key] = args[++i];
  }
  return out;
}

async function runCorpus(options) {
  const root = resolve(options.corpus);
  if (git(root, "rev-parse", "HEAD") !== CORPUS) throw new Error("corpus HEAD is not the pinned Anomaly Blood v0.0.24 commit");
  const tree = execFileSync("git", ["-C", root, "ls-tree", "-r", "-z", "--full-tree", CORPUS], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  const entries = tree.split("\0").filter(Boolean).map(record => {
    const tab = record.indexOf("\t");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    return { mode, type, oid, path: record.slice(tab + 1) };
  }).filter(entry => entry.type === "blob" && entry.path.endsWith(".blood"));
  if (entries.length !== COUNT || entries.some(e => !["100644", "100755"].includes(e.mode))) {
    throw new Error("pinned corpus count/type mismatch");
  }
  entries.sort((a, b) => lexicalOrder(a.path, b.path));
  const selected = options.file ? entries.filter(e => e.path === options.file) : entries;
  if (!selected.length) throw new Error("requested file not present in pinned corpus");
  let worker = null;
  const rows = [];
  const restart = async () => { const old = worker; worker = null; if (old) await old.terminate(); };
  const request = async (entry) => {
    worker ??= new Worker(new URL(import.meta.url));
    const w = worker;
    const result = await new Promise(resolve => {
      let finished = false;
      const complete = (result) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        w.off("message", message);
        w.off("error", fail);
        w.off("exit", exit);
        resolve(result);
      };
      const message = complete;
      const fail = e => complete(classify("internal-error", "worker-error", e.message));
      const exit = code => complete(classify("internal-error", "worker-exit", "worker exit " + code));
      const timer = setTimeout(() => complete(classify("timeout", "timeout", FILE_TIMEOUT_MS + "ms per-file limit")), FILE_TIMEOUT_MS);
      w.once("message", message);
      w.once("error", fail);
      w.once("exit", exit);
      w.postMessage({ root, path: entry.path, oid: entry.oid });
    });
    if (result.status === "timeout" || result.code === "worker-error" || result.code === "worker-exit") await restart();
    return result;
  };
  try {
    for (const entry of selected) {
      rows.push({ path: entry.path, ...await request(entry) });
    }
  } finally {
    await restart();
  }
  const counts = { accepted: 0, "lex-rejected": 0, "parse-rejected": 0, "internal-error": 0, timeout: 0 };
  const grouped = new Map();
  for (const row of rows) {
    counts[row.status]++;
    if (row.status === "accepted") continue;
    const key = JSON.stringify([row.status, row.code, row.message]);
    const group = grouped.get(key) ?? { status: row.status, code: row.code, message: row.message, count: 0, example: row.path };
    group.count++;
    grouped.set(key, group);
  }
  const diagnosticGroups = [...grouped.values()].sort((a, b) => b.count - a.count ||
    lexicalOrder(JSON.stringify([a.status,a.code,a.message]), JSON.stringify([b.status,b.code,b.message])));
  const report = {
    schema: 1, scope: options.file ? "single-file" : "all-tracked-blood-files",
    measurement: "full-file syntax accepted; not typechecked, code-generated, or executed",
    corpusRepository: "https://github.com/anomalyco/blood", corpusRevision: CORPUS,
    corpusTrackedCount: COUNT, selectedCount: selected.length,
    parserRevision: git(".", "rev-parse", "HEAD"),
    parserDirty: Boolean(git(".", "status", "--porcelain", "--", "src", "test", "scripts")),
    counts, diagnosticGroups, rows,
  };
  if (options.baseline) {
    const old = JSON.parse(await readFile(options.baseline, "utf8"));
    if (old.schema !== 1 || old.scope !== report.scope || old.corpusRevision !== CORPUS ||
        old.rows?.length !== rows.length || old.rows.some((r, i) => r.path !== rows[i].path)) {
      throw new Error("baseline corpus/scope/path mismatch; do not compare unlike denominators");
    }
    report.regressions = rows.filter((r, i) => old.rows[i].status === "accepted" && r.status !== "accepted").map(r => r.path);
    report.newlyAccepted = rows.filter((r, i) => old.rows[i].status !== "accepted" && r.status === "accepted").map(r => r.path);
  }
  await mkdir(dirname(resolve(options.output)), { recursive: true });
  await writeFile(options.output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ corpusRevision: CORPUS, parserRevision: report.parserRevision, parserDirty: report.parserDirty, selectedCount: rows.length, counts, diagnosticGroups: diagnosticGroups.slice(0, 12), regressions: report.regressions, newlyAccepted: report.newlyAccepted, report: options.output }, null, 2));
  // Ordinary syntax rejections are the baseline. Unexpected crashes, timeouts,
  // or loss of previously accepted files are failures, not hidden skips.
  if (counts["internal-error"] || counts.timeout || report.regressions?.length) process.exitCode = 1;
}

if (isMainThread) {
  await runCorpus(parseArgs(process.argv.slice(2)));
} else {
  await workerMain();
}
