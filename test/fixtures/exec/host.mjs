// A host process for test/unit/exec.test.ts: it imports src/verify/exec.ts the
// way opencode loads the plugin, then ends while work is still in flight. It
// runs under node (with type stripping: 22.18+/23.6+) and under bun.
//
//   node|bun host.mjs exit-mid-run <pidFile> <command>
//       runShell(<command>); once <pidFile> has content, print "ready" and
//       process.exit(0) with the run still in flight (QA-1.2-18).
//
//   node|bun host.mjs hung-sweeper <dir> [<sweeper executable>]
//       runArgv(node, [tree.cjs, "early-exit", <dir>]) with a sweeper that
//       hangs, aborted once the direct child exited, so the kill grace settles
//       the run with the sweep still in flight. Then release the holder, print
//       {"result": ..., "sweeper": <stand-in pid or null>} and return: the host
//       exits once nothing keeps its event loop alive (QA-1.2-19). Without an
//       executable, `spawn` is wrapped (node only) to start a node stand-in that
//       ignores its arguments and stdin and lives 60 s in place of PowerShell.
//
//   node|bun host.mjs late-sweeper <dir>
//       The same run and abort as hung-sweeper (node only), with a stand-in
//       that pins "1 tree", kills the holder at once and reports only after
//       the kill grace, so the grace settles the run with the pipes closed
//       and the sweep still reporting (QA-1.2-24).
//
//   node|bun host.mjs unpinned-sweeper <dir>
//       The same run and abort (node only), with a stand-in that never prints
//       the `pinned` marker, kills nothing and lives past the kill grace. The
//       holder is released right after the abort, so it ends on its own and
//       the grace finds the pipes closed with the sweep still pending
//       (QA-1.2-29). The output also carries `settledIn`: ms from the abort.
//
//   node host.mjs server-tree <cwd> <pidFile> <command> [<pidFile> <command> ...]
//       #189 R2-pre-2: runShell(<command>, { cwd, onSpawn }) for each pair; once
//       every <pidFile> has content, print {"server": <pid>, "roots": [...]}
//       (each root with its command) and stay alive until killed.
//
// Node targets run on $OMR_NODE when set, else process.execPath (under bun
// that is bun.exe, not node).
import childProcess from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, ...rest] = process.argv.slice(2);
const node = process.env.OMR_NODE || process.execPath;
const HUNG = "omr-hung-sweeper";
const LATE = "omr-late-sweeper";
const UNPINNED = "omr-unpinned-sweeper";
/** unpinned-sweeper's stand-in: no marker, no kill, gone after 5 s. */
const UNPINNED_SCRIPT = "process.stdin.resume(); setTimeout(() => process.exit(0), 5000);";
/**
 * late-sweeper's stand-in: pins "1 tree", kills the holder as soon as it
 * reads `kill`, and reports the kill only after LATE_REPORT_MS.
 */
const LATE_REPORT_MS = 2500;
const LATE_SCRIPT = [
  "const fs = require('node:fs');",
  "const holderFile = require('node:path').join(process.argv[1], 'holder.pid');",
  "process.stdout.write('pinned 1\\n');",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (s) => {",
  "  input += s;",
  "  if (!input.includes('kill')) return;",
  "  const holder = Number(fs.readFileSync(holderFile, 'utf8'));",
  "  process.kill(holder);",
  `  setTimeout(() => { process.stdout.write(holder + '\\n'); process.exit(0); }, ${LATE_REPORT_MS});`,
  "});",
].join("\n");
/** hung-sweeper / late-sweeper: the stand-in started in place of PowerShell. */
let standIn;
if ((mode === "hung-sweeper" && !rest[1]) || mode === "late-sweeper" || mode === "unpinned-sweeper") {
  const realSpawn = childProcess.spawn;
  // Every stand-in gets <dir> as an argument: the test's cleanup kills its pid only when that command line names <dir>.
  childProcess.spawn = (file, args, options) => {
    if (file === HUNG) standIn = realSpawn(node, ["-e", "setTimeout(() => {}, 60000)", rest[0]], options);
    else if (file === LATE) standIn = realSpawn(node, ["-e", LATE_SCRIPT, rest[0]], options);
    else if (file === UNPINNED) standIn = realSpawn(node, ["-e", UNPINNED_SCRIPT, rest[0]], options);
    else return realSpawn(file, args, options);
    return standIn;
  };
  // Before exec.ts is imported, so its `spawn` binding is the wrapper.
  syncBuiltinESMExports();
}
const exec = await import(new URL("../../../src/verify/exec.ts", import.meta.url).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, what) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`host: timed out waiting for ${what}`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

const hasContent = (file) => existsSync(file) && readFileSync(file, "utf8") !== "";

if (mode === "exit-mid-run") {
  const [pidFile, command] = rest;
  void exec.runShell(command, { timeoutMs: 60000 });
  await waitFor(() => hasContent(pidFile), pidFile);
  process.stdout.write("ready\n");
  process.exit(0);
} else if (mode === "hung-sweeper" || mode === "late-sweeper" || mode === "unpinned-sweeper") {
  const [dir, sweeper] = rest;
  exec.setSweeperExecutableForTests(mode === "late-sweeper" ? LATE : mode === "unpinned-sweeper" ? UNPINNED : sweeper || HUNG);
  const controller = new AbortController();
  const tree = fileURLToPath(new URL("./tree.cjs", import.meta.url));
  const pending = exec.runArgv(node, [tree, "early-exit", dir], { cwd: dir, timeoutMs: 60000, signal: controller.signal });
  // Abort once the direct child exited and the sweeper was armed, so the kill
  // is the sweep's (tree.cjs writes holder.pid last).
  const childFile = join(dir, "child.pid");
  await waitFor(() => hasContent(join(dir, "holder.pid")), "holder.pid");
  const child = Number(readFileSync(childFile, "utf8"));
  await waitFor(() => !alive(child), "the direct child to exit");
  await sleep(500);
  controller.abort();
  const abortedAt = Date.now();
  // unpinned-sweeper: the holder ends on its own inside the grace.
  if (mode === "unpinned-sweeper") writeFileSync(join(dir, "release"), "");
  const result = await pending;
  const settledIn = Date.now() - abortedAt;
  writeFileSync(join(dir, "release"), "");
  process.stdout.write(`${JSON.stringify({ result, sweeper: standIn?.pid ?? null, settledIn })}\n`);
} else if (mode === "server-tree") {
  // #189 R2-pre-2: a "server" that runs each <command> through runShell in <cwd>, recording its root through onSpawn;
  // once every <pidFile> has content (the grandchildren run), it prints {"server", "roots"} and waits to be killed.
  const [cwd, ...pairs] = rest;
  const runs = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) runs.push({ pidFile: pairs[i], command: pairs[i + 1] });
  const roots = [];
  for (const { command } of runs) {
    void exec.runShell(command, { cwd, timeoutMs: 600000, onSpawn: (root) => roots.push({ ...root, command }) });
  }
  await waitFor(() => roots.length === runs.length && runs.every(({ pidFile }) => hasContent(pidFile)), "the grandchildren");
  process.stdout.write(`${JSON.stringify({ server: process.pid, roots })}\n`);
  setInterval(() => {}, 1000);
} else {
  process.stderr.write(`host: unknown mode ${mode}\n`);
  process.exit(2);
}
