// Whole-database snapshot in a git repository: this fork's own "cloud sync".
//
// One-way backup, not a live multi-device sync. Each push rewrites the snapshot
// from the local database, so the last machine to push wins. Restore goes
// through /api/import (scripts/snapshot-memories.ts pull).
//
// The snapshot holds every prompt in plain text, so the remote must be a
// private repository.

import { Database } from 'bun:sqlite';
import { execFileSync, spawn } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { logger } from '../../utils/logger.js';
import { DB_PATH } from '../../shared/paths.js';
import { sanitizeEnv } from '../../supervisor/env-sanitizer.js';

export const DEFAULT_SNAPSHOT_REPO = 'https://github.com/Max2535/claude-mem-snapshots.git';

// In import order: /api/import needs a session before its children.
export const SNAPSHOT_TABLES = [
  { table: 'sdk_sessions', key: 'sessions', epoch: 'started_at_epoch' },
  { table: 'session_summaries', key: 'summaries', epoch: 'created_at_epoch' },
  { table: 'observations', key: 'observations', epoch: 'created_at_epoch' },
  { table: 'user_prompts', key: 'prompts', epoch: 'created_at_epoch' },
] as const;

// Row ids and sync bookkeeping mean nothing on another machine.
const LOCAL_COLUMNS = ['id', 'session_db_id', 'worker_port', 'synced_at', 'origin_device_id', 'origin_local_id', 'sync_rev'];

// ponytail: one file per table per month. GitHub rejects files over 100 MB;
// the busiest month so far is about 20 MB. Split by day if this ever throws.
const MAX_FILE_BYTES = 95_000_000;

// The worker's JSON body limit is 5 MB (src/services/worker/http/middleware.ts).
const BATCH_BYTES = 3_000_000;

const PUSH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const PUSH_TIMEOUT_MS = 30 * 60 * 1000;

export type SnapshotCounts = Record<(typeof SNAPSHOT_TABLES)[number]['key'], number>;

export function snapshotDir(): string {
  return process.env.CLAUDE_MEM_SNAPSHOT_DIR || join(homedir(), '.claude-mem-snapshots');
}

export function snapshotRepo(): string {
  return process.env.CLAUDE_MEM_SNAPSHOT_REPO || DEFAULT_SNAPSHOT_REPO;
}

export function exportSnapshot(dbPath: string, dir: string): SnapshotCounts {
  const db = new Database(dbPath, { readonly: true });
  const counts = {} as SnapshotCounts;
  try {
    for (const { table, key, epoch } of SNAPSHOT_TABLES) {
      const rows = db.query(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[];
      const byMonth = new Map<string, string[]>();
      for (const row of rows) {
        for (const column of LOCAL_COLUMNS) delete row[column];
        const month = new Date(row[epoch] as number).toISOString().slice(0, 7);
        const lines = byMonth.get(month) ?? [];
        lines.push(JSON.stringify(row));
        byMonth.set(month, lines);
      }

      // Rewritten whole each run so a row deleted locally leaves the snapshot too.
      rmSync(join(dir, key), { recursive: true, force: true });
      mkdirSync(join(dir, key), { recursive: true });
      for (const [month, lines] of byMonth) {
        const body = lines.join('\n') + '\n';
        if (Buffer.byteLength(body) > MAX_FILE_BYTES) {
          throw new Error(`${key}/${month}.jsonl is over ${MAX_FILE_BYTES} bytes, too large for GitHub`);
        }
        writeFileSync(join(dir, key, `${month}.jsonl`), body);
      }
      counts[key] = rows.length;
    }
  } finally {
    db.close();
  }
  // Without this, autocrlf rewrites every line ending on a Windows checkout.
  writeFileSync(join(dir, '.gitattributes'), '* -text\n');
  return counts;
}

/** Request bodies for /api/import, each under the worker's body limit. */
export function* snapshotBatches(dir: string): Generator<{ key: string; rows: number; body: string }> {
  for (const { key } of SNAPSHOT_TABLES) {
    const tableDir = join(dir, key);
    if (!existsSync(tableDir)) continue;

    let lines: string[] = [];
    let bytes = 0;
    const flush = () => {
      const batch = { key, rows: lines.length, body: `{"${key}":[${lines.join(',')}]}` };
      lines = [];
      bytes = 0;
      return batch;
    };

    for (const file of readdirSync(tableDir).filter((f) => f.endsWith('.jsonl')).sort()) {
      for (const line of readFileSync(join(tableDir, file), 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        const size = Buffer.byteLength(line) + 1;
        if (lines.length > 0 && bytes + size > BATCH_BYTES) yield flush();
        lines.push(line);
        bytes += size;
      }
    }
    if (lines.length > 0) yield flush();
  }
}

function git(dir: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'inherit', windowsHide: true });
}

export function syncSnapshotClone(dir: string, repo: string): void {
  if (existsSync(join(dir, '.git'))) {
    git(dir, 'pull', '--ff-only');
  } else {
    execFileSync('git', ['clone', repo, dir], { stdio: 'inherit', windowsHide: true });
  }
}

/**
 * Blocks for the whole export and upload: run it in its own process.
 * Returns a one-line report for the caller to print.
 */
export function pushSnapshot(dir: string = snapshotDir(), repo: string = snapshotRepo()): string {
  syncSnapshotClone(dir, repo);
  const counts = exportSnapshot(DB_PATH, dir);
  const summary = SNAPSHOT_TABLES.map(({ key }) => `${counts[key]} ${key}`).join(', ');

  git(dir, 'add', '-A');
  if (execFileSync('git', ['status', '--porcelain'], { cwd: dir, windowsHide: true }).length === 0) {
    return `Exported ${summary}. Snapshot already up to date, nothing to push.`;
  }
  git(dir, 'commit', '--quiet', '-m', `snapshot ${new Date().toISOString().slice(0, 10)}: ${summary}`);
  git(dir, 'push');
  return `Exported and pushed ${summary}.`;
}

// ---------------------------------------------------------------------------
// Worker side: daily push and status for /api/sync/status.
// ---------------------------------------------------------------------------

export interface SnapshotStatus {
  /** Commit time of the clone's HEAD, epoch ms. */
  lastPushAt: number | null;
  lastError: string | null;
  running: boolean;
}

let lastAttemptAt = 0;
let lastError: string | null = null;
let running = false;

/** Opt-in is the clone itself: no clone (never pushed or pulled here) means off. */
export function snapshotStatus(dir: string = snapshotDir()): SnapshotStatus | null {
  if (!existsSync(join(dir, '.git'))) return null;
  let lastPushAt: number | null = null;
  try {
    const seconds = execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    lastPushAt = Number(seconds.toString().trim()) * 1000 || null;
  } catch {
    // A clone with no commits yet: status stays "never pushed".
  }
  return { lastPushAt, lastError, running };
}

export function snapshotDue(lastPushAt: number | null, attemptedAt: number, now: number): boolean {
  return now - Math.max(lastPushAt ?? 0, attemptedAt) >= PUSH_INTERVAL_MS;
}

/**
 * Pushes once a day by re-running the worker script as `snapshot-push`, so the
 * export and the upload never block the worker's event loop.
 */
export function startSnapshotSchedule(workerScript: string): void {
  const tick = () => {
    const status = snapshotStatus();
    if (!status || running || !snapshotDue(status.lastPushAt, lastAttemptAt, Date.now())) return;

    running = true;
    lastAttemptAt = Date.now();
    let stderr = '';
    const child = spawn(process.execPath, [workerScript, 'snapshot-push'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      timeout: PUSH_TIMEOUT_MS,
      // Fail instead of waiting on a credential prompt nobody can see.
      env: { ...sanitizeEnv(process.env), GIT_TERMINAL_PROMPT: '0' },
    });
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    const finish = (error: string | null) => {
      running = false;
      lastError = error;
      if (error) logger.warn('CLOUD_SYNC', 'Snapshot push failed', { error });
      else logger.info('CLOUD_SYNC', 'Snapshot pushed');
    };
    child.on('error', (error) => finish(error.message));
    child.on('exit', (code) => finish(code === 0 ? null : stderr.trim().split('\n').pop() || `snapshot-push exited with ${code}`));
  };

  setTimeout(tick, 60_000).unref();
  setInterval(tick, CHECK_INTERVAL_MS).unref();
}
