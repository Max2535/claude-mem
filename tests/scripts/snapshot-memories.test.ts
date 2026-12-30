import { describe, it, expect, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { DataRoutes } from '../../src/services/worker/http/routes/DataRoutes.js';
import { exportSnapshot, snapshotBatches } from '../../scripts/snapshot-memories.js';
import { snapshotDue } from '../../src/services/sync/GitSnapshot.js';

function importHandler(store: SessionStore): (body: unknown) => Record<string, number> {
  const routes = new DataRoutes(
    {} as any,
    { getSessionStore: () => store, getChromaSync: () => null } as any,
    {} as any,
    {} as any,
    {} as any,
    Date.now(),
  );
  let chain: any[] = [];
  const app = {
    get: mock(() => {}),
    delete: mock(() => {}),
    post: mock((path: string, ...rest: any[]) => {
      if (path === '/api/import') chain = rest;
    }),
  };
  routes.setupRoutes(app as any);

  return (body) => {
    let stats: Record<string, number> | undefined;
    const res: any = {
      json: (payload: any) => { stats = payload.stats; },
      status: (code: number) => ({ json: (payload: any) => { throw new Error(`${code} ${JSON.stringify(payload)}`); } }),
    };
    const req: any = { path: '/api/import', query: {}, body };
    const run = (i: number): void => chain[i]?.(req, res, () => run(i + 1));
    run(0);
    if (!stats) throw new Error('import returned no stats');
    return stats;
  };
}

function restore(dir: string, store: SessionStore): Record<string, number> {
  const send = importHandler(store);
  const totals: Record<string, number> = {};
  for (const batch of snapshotBatches(dir)) {
    for (const [name, value] of Object.entries(send(JSON.parse(batch.body)))) {
      totals[name] = (totals[name] ?? 0) + value;
    }
  }
  return totals;
}

const count = (store: SessionStore, table: string): number =>
  (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('snapshot-memories', () => {
  it('restores every row, including later summaries and orphaned children', () => {
    const work = mkdtempSync(join(tmpdir(), 'snapshot-memories-'));
    const dbPath = join(work, 'source.db');
    const source = new SessionStore(dbPath);
    const target = new SessionStore(':memory:');
    try {
      const at = (day: number) => Date.UTC(2026, 8, day);
      const iso = (day: number) => new Date(at(day)).toISOString();
      const session = (id: string) => ({
        content_session_id: `content-${id}`, memory_session_id: `mem-${id}`, project: 'p', user_prompt: 'hi',
        started_at: iso(1), started_at_epoch: at(1), completed_at: null, completed_at_epoch: null, status: 'completed',
      });
      const summary = (id: string, day: number) => ({
        memory_session_id: `mem-${id}`, project: 'p', request: `r${day}`, investigated: null, learned: null,
        completed: null, next_steps: null, files_read: null, files_edited: null, notes: null,
        prompt_number: day, discovery_tokens: 0, created_at: iso(day), created_at_epoch: at(day),
      });
      const observation = (id: string, title: string | null, day: number) => ({
        memory_session_id: `mem-${id}`, project: 'p', text: null, type: 'discovery', title, subtitle: null,
        facts: null, narrative: `n-${title}`, concepts: null, files_read: null, files_modified: null,
        prompt_number: 1, discovery_tokens: 5, created_at: iso(day), created_at_epoch: at(day),
        generated_by_model: 'model-x',
      });

      source.importSdkSession(session('kept'));
      source.importSdkSession(session('gone'));
      source.importSessionSummary(summary('kept', 2));
      source.importSessionSummary(summary('kept', 3));
      source.importSessionSummary(summary('gone', 4));
      source.importObservation(observation('kept', 'a', 2));
      source.importObservation(observation('kept', null, 3));
      source.importObservation(observation('gone', 'c', 4));
      source.importUserPrompt({
        content_session_id: 'content-kept', prompt_number: 1, prompt_text: 'hello',
        created_at: iso(2), created_at_epoch: at(2),
      });
      // Legacy orphans: children whose session row is gone (#3378).
      source.db.run('PRAGMA foreign_keys = OFF');
      source.db.run("DELETE FROM sdk_sessions WHERE memory_session_id = 'mem-gone'");
      source.close();

      const dir = join(work, 'snapshot');
      expect(exportSnapshot(dbPath, dir)).toEqual({ sessions: 1, summaries: 3, observations: 3, prompts: 1 });

      const first = restore(dir, target);
      expect(first.summariesImported).toBe(3);
      expect(first.observationsImported).toBe(3);
      expect(first.promptsImported).toBe(1);
      expect(count(target, 'sdk_sessions')).toBe(2); // the exported one + a stub for the orphans

      const restored = target.db.prepare(
        "SELECT content_hash, generated_by_model FROM observations WHERE title = 'a'"
      ).get() as { content_hash: string; generated_by_model: string };
      expect(restored.content_hash).toHaveLength(16);
      expect(restored.generated_by_model).toBe('model-x');
      const prompt = target.db.prepare('SELECT session_db_id FROM user_prompts').get() as { session_db_id: number | null };
      expect(prompt.session_db_id).not.toBeNull();

      const second = restore(dir, target);
      expect(second.summariesImported + second.observationsImported + second.promptsImported + second.sessionsImported).toBe(0);
      expect(count(target, 'observations')).toBe(3);
      expect(count(target, 'session_summaries')).toBe(3);
    } finally {
      target.close();
      // The store's prepared statements hold the file open on Windows until collected.
      Bun.gc(true);
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('snapshotDue', () => {
  it('waits a day after the last push or the last attempt, whichever is later', () => {
    const DAY = 86_400_000;
    const now = 10 * DAY;
    expect(snapshotDue(now - DAY, 0, now)).toBe(true);
    expect(snapshotDue(now - DAY + 1, 0, now)).toBe(false);
    expect(snapshotDue(now - 5 * DAY, now - 1000, now)).toBe(false);
    expect(snapshotDue(null, 0, now)).toBe(true);
  });
});
