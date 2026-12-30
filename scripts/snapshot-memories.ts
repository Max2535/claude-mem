#!/usr/bin/env bun

// Whole-database snapshot in a git repository, and restore from it.
//
//   bun scripts/snapshot-memories.ts push   # local database -> repo, commit, push
//   bun scripts/snapshot-memories.ts pull   # repo -> running worker (/api/import)
//
//   CLAUDE_MEM_SNAPSHOT_REPO   remote to clone (default below)
//   CLAUDE_MEM_SNAPSHOT_DIR    local clone (default ~/.claude-mem-snapshots)
//
// The worker pushes daily once a clone exists (src/services/sync/GitSnapshot.ts).
//
// export-memories.ts goes through search, so it only returns what a query
// matches; this reads the tables directly. The snapshot holds every prompt in
// plain text, so the remote must be a private repository.

import { SettingsDefaultsManager } from '../src/shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../src/shared/paths.js';
import {
  SNAPSHOT_TABLES as TABLES,
  pushSnapshot,
  snapshotBatches,
  snapshotDir,
  snapshotRepo,
  syncSnapshotClone,
} from '../src/services/sync/GitSnapshot.js';

export { exportSnapshot, snapshotBatches, type SnapshotCounts } from '../src/services/sync/GitSnapshot.js';

async function pull(dir: string, repo: string): Promise<void> {
  syncSnapshotClone(dir, repo);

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
  const dir = snapshotDir();
  const repo = snapshotRepo();

  try {
    if (command === 'push') {
      console.log(pushSnapshot(dir, repo));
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
