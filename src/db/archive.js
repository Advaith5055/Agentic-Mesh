/**
 * Log archiving. A long-running node collects diagnostic rows that are useful for a while and
 * then only take space: the activity feed, per-message replication timings and model call
 * records. Rows older than a chosen number of days are written to gzip-compressed JSON Lines
 * files under DATA_DIR/archive and then deleted from the database.
 *
 * Two logs are deliberately NOT archived:
 *   mesh_log      the replication ledger. A node that joins late or was offline for weeks catches
 *                 up from it, row history is rebuilt from it, and rejected changes in it are what
 *                 conflict resolution reads. Cutting it would break all three.
 *   audit_events  each entry hashes the one before it; removing old entries would break the chain
 *                 that makes tampering detectable.
 *
 * A file is written and read back before its rows are deleted, so a failed write loses nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** table -> its time column. Only these are ever archived. */
export const ARCHIVABLE = { agent_events: 'ts', replication_metrics: 'ts', model_calls: 'ts' };
const KEPT = {
  mesh_log: { time: 'applied_at', why: 'Needed for catch-up, row history and conflict resolution' },
  audit_events: { time: 'ts', why: 'A hash chain: removing entries would hide tampering' },
};
const LABELS = { agent_events: 'Agent activity', replication_metrics: 'Replication timings', model_calls: 'Model calls', mesh_log: 'Replication ledger', audit_events: 'Audit trail' };
const OPEN_TASKS = "SELECT id FROM tasks WHERE status NOT IN ('COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED')";

export class ArchiveError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const stat = (db, table, time) => db.prepare(`SELECT COUNT(*) AS n, MIN(${time}) AS oldest, MAX(${time}) AS newest FROM ${table}`).get();

/** Sizes of the logs, what is kept and why, and the archive files written so far. */
export function storageSummary(db, { dir = null, afterDays = 0 } = {}) {
  const logs = [
    ...Object.entries(ARCHIVABLE).map(([table, time]) => ({ table, label: LABELS[table], archivable: true, ...rename(stat(db, table, time)) })),
    ...Object.entries(KEPT).map(([table, k]) => ({ table, label: LABELS[table], archivable: false, why: k.why, ...rename(stat(db, table, k.time)) })),
  ];
  const pages = db.pragma('page_count', { simple: true });
  const pageSize = db.pragma('page_size', { simple: true });
  let files = [];
  if (dir && fs.existsSync(dir)) {
    files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl.gz'))
      .map((name) => ({ name, bytes: fs.statSync(path.join(dir, name)).size }))
      .sort((a, b) => (a.name < b.name ? 1 : -1));
  }
  return { database_bytes: pages * pageSize, logs, archive: { dir, files, bytes: files.reduce((n, f) => n + f.bytes, 0) }, after_days: afterDays };
}

const rename = (s) => ({ rows: s.n, oldest: s.oldest, newest: s.newest });

/**
 * Moves diagnostic rows older than `days` into archive files.
 * Activity of requests that are still in progress stays, whatever its age.
 * @returns {{ cutoff, dry_run, tables: Array<{ table, rows, file, bytes }>, rows }}
 */
export function archiveOlderThan(db, { days, dir, now = new Date(), dryRun = false } = {}) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 1 || n > 3650) throw new ArchiveError(400, 'BAD_REQUEST', '"days" must be a number from 1 to 3650');
  if (!dir) throw new ArchiveError(409, 'NO_ARCHIVE_DIR', 'This node keeps its database in memory, so there is nowhere to write archive files');
  const cutoff = new Date(now.getTime() - n * 86_400_000).toISOString();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const tables = [];

  for (const [table, time] of Object.entries(ARCHIVABLE)) {
    const keepOpen = table === 'agent_events' ? ` AND (task_id IS NULL OR task_id NOT IN (${OPEN_TASKS}))` : '';
    const where = `${time} < ?${keepOpen}`;
    const rows = db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY ${time}`).all(cutoff);
    if (rows.length === 0 || dryRun) {
      tables.push({ table, label: LABELS[table], rows: rows.length, file: null, bytes: 0 });
      continue;
    }
    fs.mkdirSync(dir, { recursive: true });
    const name = `${table}-${rows[0][time].slice(0, 10)}_${rows.at(-1)[time].slice(0, 10)}-${stamp}.jsonl.gz`;
    const file = path.join(dir, name);
    const partial = `${file}.part`;
    fs.writeFileSync(partial, zlib.gzipSync(rows.map((r) => JSON.stringify(r)).join('\n') + '\n'));
    // Read it back before deleting anything: the file must hold every row.
    const written = zlib.gunzipSync(fs.readFileSync(partial)).toString('utf8').split('\n').filter(Boolean).length;
    if (written !== rows.length) {
      fs.rmSync(partial, { force: true });
      throw new ArchiveError(500, 'ARCHIVE_WRITE_FAILED', `The archive file for ${table} holds ${written} of ${rows.length} rows; nothing was deleted`);
    }
    fs.renameSync(partial, file);
    const deleted = db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(cutoff).changes;
    tables.push({ table, label: LABELS[table], rows: deleted, file: name, bytes: fs.statSync(file).size });
  }
  return { cutoff, days: n, dry_run: dryRun, tables, rows: tables.reduce((sum, t) => sum + t.rows, 0) };
}

/** Reads an archive file back into rows (for analysis, or to check a file). */
export function readArchive(file) {
  return zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
