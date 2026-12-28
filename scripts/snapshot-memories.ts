#!/usr/bin/env bun

// Whole-database snapshot in a git repository, and restore from it.
//
//   bun scripts/snapshot-memories.ts push   # local database -> repo, commit, push
//   bun scripts/snapshot-memories.ts pull   # repo -> running worker (/api/import)
//
//   CLAUDE_MEM_SNAPSHOT_REPO   remote to clone (default below)
//   CLAUDE_MEM_SNAPSHOT_DIR    local clone (default ~/.claude-mem-snapshots)
//
// export-memories.ts goes through search, so it only returns what a query
// matches; this reads the tables directly. The snapshot holds every prompt in
// plain text, so the remote must be a private repository.

import { Database } from 'bun:sqlite';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { SettingsDefaultsManager } from '../src/shared/SettingsDefaultsManager.js';
import { DB_PATH, USER_SETTINGS_PATH } from '../src/shared/paths.js';

const DEFAULT_REPO = 'https://github.com/Max2535/claude-mem-snapshots.git';

// In import order: /api/import needs a session before its children.
const TABLES = [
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

export type SnapshotCounts = Record<(typeof TABLES)[number]['key'], number>;

export function exportSnapshot(dbPath: string, dir: string): SnapshotCounts {
  const db = new Database(dbPath, { readonly: true });
  const counts = {} as SnapshotCounts;
  try {
    for (const { table, key, epoch } of TABLES) {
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
  for (const { key } of TABLES) {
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
  execFileSync('git', args, { cwd: dir, stdio: 'inherit' });
}

function syncClone(dir: string, repo: string): void {
  if (existsSync(join(dir, '.git'))) {
    git(dir, 'pull', '--ff-only');
  } else {
    execFileSync('git', ['clone', repo, dir], { stdio: 'inherit' });
  }
}

function push(dir: string, repo: string): void {
  syncClone(dir, repo);
  const counts = exportSnapshot(DB_PATH, dir);
  const summary = TABLES.map(({ key }) => `${counts[key]} ${key}`).join(', ');
  console.log(`Exported ${summary}`);

  git(dir, 'add', '-A');
  if (execFileSync('git', ['status', '--porcelain'], { cwd: dir }).length === 0) {
    console.log('Snapshot already up to date, nothing to push.');
    return;
  }
  git(dir, 'commit', '--quiet', '-m', `snapshot ${new Date().toISOString().slice(0, 10)}: ${summary}`);
  git(dir, 'push');
}

async function pull(dir: string, repo: string): Promise<void> {
  syncClone(dir, repo);

  const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
  const host = process.env.CLAUDE_MEM_WORKER_HOST || settings.CLAUDE_MEM_WORKER_HOST;
  const port = process.env.CLAUDE_MEM_WORKER_PORT || settings.CLAUDE_MEM_WORKER_PORT;
  const url = `http://${host}:${port}/api/import`;

  const totals: Record<string, number> = {};
  for (const batch of snapshotBatches(dir)) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: batch.body,
      });
    } catch (error) {
      throw new Error(`Worker not reachable at ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      // Rows already sent stay imported; a rerun skips them as duplicates.
      throw new Error(`Import of ${batch.rows} ${batch.key} failed: ${response.status} ${await response.text()}`);
    }
    const { stats } = (await response.json()) as { stats: Record<string, number> };
    for (const [name, value] of Object.entries(stats)) totals[name] = (totals[name] ?? 0) + value;
    console.log(`  ${batch.key}: ${batch.rows} rows sent`);
  }

  console.log('Restore complete:');
  for (const { key } of TABLES) {
    console.log(`  ${key}: ${totals[`${key}Imported`] ?? 0} imported, ${totals[`${key}Skipped`] ?? 0} skipped`);
  }
  // ponytail: Chroma indexing of imported observations runs in the worker's
  // background and is not awaited here; its boot-time backfill covers a miss.
}

if (import.meta.main) {
  const command = process.argv[2];
  const dir = process.env.CLAUDE_MEM_SNAPSHOT_DIR || join(homedir(), '.claude-mem-snapshots');
  const repo = process.env.CLAUDE_MEM_SNAPSHOT_REPO || DEFAULT_REPO;

  try {
    if (command === 'push') {
      push(dir, repo);
    } else if (command === 'pull') {
      await pull(dir, repo);
    } else {
      console.error('Usage: bun scripts/snapshot-memories.ts <push|pull>');
      process.exit(1);
    }
  } catch (error) {
    console.error(`Snapshot ${command} failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
