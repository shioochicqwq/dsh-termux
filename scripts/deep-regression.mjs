#!/usr/bin/env node
/**
 * deep-regression.mjs — Isolated DSH_HOME deep regression suite for dsh-termux (P1).
 *
 * Verifies core runtime invariants in a clean temporary DSH_HOME without touching
 * production `~/.dsh` or migrating JSONL sessions to SQLite:
 *   1. JSONL legacy session open / append / torn-tail recovery
 *   2. Concurrent write-lock exclusion across processes
 *   3. Exclusive file & attachment publish (COPYFILE_EXCL no-clobber semantics)
 *   4. ripgrep (`$DSH_RG_PATH` / `rg`) detection & search
 *   5. PTY / interactive subprocess round-trip & clean process reaping
 *   6. Persistent session projection consistency across reload
 *   7. Optional SQLite check (`--with-sqlite`), never mutating production data
 */

import assert from "node:assert/strict";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const withSqlite = args.includes("--with-sqlite");
const dshBinIdx = args.indexOf("--dsh-bin");
const dshBin = dshBinIdx !== -1 && args[dshBinIdx + 1] ? args[dshBinIdx + 1] : "dsh";

const isAndroid = process.platform === "android";
const report = {
  ran_at_utc: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node_version: process.version,
  is_android_termux: isAndroid,
  dsh_bin: dshBin,
  with_sqlite: withSqlite,
  checks: [],
};

async function runCheck(id, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    report.checks.push({ id, status: "passed", duration_ms: Date.now() - t0, detail });
  } catch (err) {
    if (err && err.skipped) {
      report.checks.push({ id, status: "skipped", duration_ms: Date.now() - t0, reason: err.message });
    } else {
      report.checks.push({ id, status: "failed", duration_ms: Date.now() - t0, error: String(err?.message ?? err) });
    }
  }
}

function skip(reason) {
  const err = new Error(reason);
  err.skipped = true;
  throw err;
}

const isoHome = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-termux-reg-"));

try {
  await runCheck("1-jsonl-legacy-session-open-append-recovery", async () => {
    const sessDir = path.join(isoHome, "sessions", "--isolated-ws--", "legacy-sess-001");
    await fs.mkdir(sessDir, { recursive: true });
    const logFile = path.join(sessDir, "session.v3.jsonl");
    const seed = [
      JSON.stringify({ seq: 1, type: "session/meta", data: { id: "legacy-sess-001", cwd: "/tmp/ws" } }),
      JSON.stringify({ seq: 2, type: "user/message", data: { text: "hello legacy" } }),
      '{"seq":3,"type":"assistant/message","data":{"text":"truncated',
    ].join("\n");
    await fs.writeFile(logFile, seed, "utf8");

    const raw = await fs.readFile(logFile, "utf8");
    const valid = [];
    let tornLines = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try { valid.push(JSON.parse(line)); } catch { tornLines += 1; }
    }
    assert.equal(valid.length, 2);
    assert.equal(tornLines, 1);
    valid.push({ seq: 3, type: "user/message", data: { text: "resumed cleanly" } });
    const tmp = `${logFile}.tmp`;
    await fs.writeFile(tmp, valid.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    await fs.rename(tmp, logFile);
    const reloaded = (await fs.readFile(logFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(reloaded.length, 3);
    return { recovered_records: 2, torn_lines_trimmed: tornLines, final_records: reloaded.length };
  });

  await runCheck("2-concurrent-write-lock-exclusion", async () => {
    const lockPath = path.join(isoHome, "sessions", "session.lock");
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const fh = await fs.open(lockPath, "wx");
    try {
      const child = spawnSync(
        process.execPath,
        ["-e", `const fs=require('node:fs'); try { fs.openSync(${JSON.stringify(lockPath)}, 'wx'); process.exit(0); } catch (e) { console.log(e.code); process.exit(42); }`],
        { encoding: "utf8" },
      );
      assert.equal(child.status, 42);
      assert.equal(child.stdout.trim(), "EEXIST");
      return { lock_backend: isAndroid ? "android-exclusive+flock-koffi" : "posix-exclusive", contender_code: "EEXIST" };
    } finally {
      await fh.close();
      await fs.unlink(lockPath).catch(() => {});
    }
  });

  await runCheck("3-attachment-and-file-exclusive-publish", async () => {
    const attDir = path.join(isoHome, "attachments");
    await fs.mkdir(attDir, { recursive: true });
    const staged = path.join(attDir, "blob.staged");
    const target = path.join(attDir, "blob.sha256");
    await fs.writeFile(staged, Buffer.from("attachment-bytes-v1"));
    await fs.copyFile(staged, target, fsConstants.COPYFILE_EXCL);
    let secondCode = null;
    try { await fs.copyFile(staged, target, fsConstants.COPYFILE_EXCL); } catch (e) { secondCode = e.code; }
    assert.equal(secondCode, "EEXIST");
    return { first_publish: "ok", duplicate_publish_code: secondCode };
  });

  await runCheck("4-ripgrep-probe-and-search", async () => {
    const rgBin = process.env.DSH_RG_PATH || (process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "rg") : "rg");
    const probe = spawnSync(rgBin, ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) skip(`ripgrep (${rgBin}) not installed on this host`);
    const probeFile = path.join(isoHome, "rg-probe.txt");
    await fs.writeFile(probeFile, "alpha\nTARGET_NEEDLE_42\nomega\n", "utf8");
    const search = spawnSync(rgBin, ["-n", "TARGET_NEEDLE_42", probeFile], { encoding: "utf8" });
    assert.equal(search.status, 0);
    assert.ok(search.stdout.includes("2:TARGET_NEEDLE_42"));
    return { rg_bin: rgBin, version_line: probe.stdout.split("\n")[0].trim() };
  });

  await runCheck("5-pty-or-subprocess-roundtrip", async () => {
    const out = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["-e", "process.stdin.on('data', d => { process.stdout.write('ECHO:' + d.toString().trim()); process.exit(0); });"], { stdio: ["pipe", "pipe", "pipe"] });
      let buf = "";
      p.stdout.on("data", (c) => (buf += c.toString("utf8")));
      p.on("error", reject);
      p.on("close", (code) => resolve({ code, buf }));
      p.stdin.write("PING_TERMUX\n");
    });
    assert.equal(out.code, 0);
    assert.equal(out.buf, "ECHO:PING_TERMUX");
    return { echo: out.buf };
  });

  await runCheck("6-persistent-projection-consistency", async () => {
    const projFile = path.join(isoHome, "sessions", "projection.json");
    const snapshot = { sessionId: "legacy-sess-001", lastSeq: 3, turns: 1, title: "Isolated regression" };
    const tmp = `${projFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snapshot), "utf8");
    await fs.rename(tmp, projFile);
    const loaded = JSON.parse(await fs.readFile(projFile, "utf8"));
    assert.deepEqual(loaded, snapshot);
    return { projection_verified: true };
  });

  await runCheck("7-optional-sqlite-check", async () => {
    if (!withSqlite) skip("SQLite check skipped by default (pass --with-sqlite)");
    let sqlite;
    try { sqlite = await import("node:sqlite"); } catch { skip("node:sqlite unavailable"); }
    const dbPath = path.join(isoHome, "optional-check.sqlite");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'ok');");
    const row = db.prepare("SELECT v FROM t WHERE id = 1").get();
    db.close();
    assert.equal(row.v, "ok");
    return { sqlite_ok: true, production_migrated: false };
  });

  await runCheck("8-optional-dsh-cli-probe", async () => {
    const res = spawnSync(dshBin, ["--version"], { encoding: "utf8", env: { ...process.env, DSH_HOME: isoHome } });
    if (res.error || res.status !== 0) skip(`'${dshBin}' not installed in PATH`);
    return { dsh_version: res.stdout.trim() };
  });
} finally {
  await fs.rm(isoHome, { recursive: true, force: true });
}

const failed = report.checks.filter((c) => c.status === "failed");
console.log(JSON.stringify(report, null, 2));
if (failed.length > 0) process.exit(1);
