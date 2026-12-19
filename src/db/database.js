import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { APP_DDL, SYSTEM_DDL, SCHEMA_VERSION } from './schema.js';

/**
 * Opens (creating if needed) a node's SQLite database with the pragmas from the paper:
 * WAL so readers continue during gossip replay, foreign keys on, synchronous=NORMAL.
 * Pass ':memory:' for tests.
 */
export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(SYSTEM_DDL);
  db.exec(APP_DDL);
  const row = db.prepare("SELECT value FROM node_meta WHERE key = 'schema_version'").get();
  const current = row ? Number(row.value) : 0;
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than this code (${SCHEMA_VERSION}). ` +
        'Update the code or point DATA_DIR at a different folder.',
    );
  }
  db.prepare(
    "INSERT INTO node_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION));
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM node_meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO node_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export const nowIso = () => new Date().toISOString();

export const parseJson = (text, fallback = null) => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};
