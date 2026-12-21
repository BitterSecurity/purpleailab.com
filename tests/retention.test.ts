import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cli = join(import.meta.dir, '../src/retention.ts');
const all = ['--category', 'analytics', '--category', 'counters', '--category', 'waitlist', '--category', 'contacts'];
async function command(file: string, extra: string[] = [], before = '2024-01-01', selected = all) {
  const child = Bun.spawn([process.execPath, cli, '--db', file, '--before', before, ...selected, ...extra], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}
function count(db: Database, table: string): number {
  const row = db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
}
function setup(legacy: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'retention-test-'));
  const file = join(dir, 'test.db');
  const db = new Database(file, { create: true });
  db.exec(`CREATE TABLE waitlist (id INTEGER PRIMARY KEY, email TEXT, created_at TEXT);
    CREATE TABLE contacts (id INTEGER PRIMARY KEY, message TEXT, created_at TEXT);
    ${legacy ? 'CREATE TABLE page_views (id INTEGER PRIMARY KEY, path TEXT, created_at TEXT);' : 'CREATE TABLE daily_views (day TEXT PRIMARY KEY, views INTEGER);'}
    INSERT INTO waitlist VALUES (1, 'private-email', '2023-12-31 23:59:59'), (2, 'new-email', '2024-01-01 00:00:00'), (3, 'bad-email', '2023-02-29 00:00:00');
    INSERT INTO contacts VALUES (1, 'private-message', '2023-12-31T23:59:59.999Z'), (2, 'bad-message', 'nonsense');`);
  if (legacy) db.exec("INSERT INTO page_views VALUES (1, 'private-path', '2020-01-01 00:00:00'), (2, '/new', '2024-01-01 00:00:00'), (3, '/bad', NULL)");
  else db.exec("INSERT INTO daily_views VALUES ('2023-12-31', 4), ('2024-01-01', 2), ('2023-02-29', 3)");
  return { dir, file, db };
}

for (const legacy of [true, false]) {
  test(`preview and atomic retention on ${legacy ? 'historical' : 'current'} schema`, async () => {
    const { dir, file, db } = setup(legacy);
    try {
      const files = readdirSync(dir);
      const preview = await command(file);
      expect(preview.code).toBe(0);
      expect(readdirSync(dir)).toEqual(files);
      expect(preview.stdout).not.toContain('private');
      expect(preview.stderr).toBe('');
      const result = JSON.parse(preview.stdout);
      expect(result.categories.waitlist).toEqual({ eligible: 1, invalid: 1 });
      expect(result.categories.contacts).toEqual({ eligible: 1, invalid: 1 });
      expect(result.categories[legacy ? 'analytics' : 'counters']).toEqual({ eligible: 1, invalid: 1 });
      expect(result.categories[legacy ? 'counters' : 'analytics']).toEqual({ eligible: 0, invalid: 0 });
      expect(count(db, 'waitlist')).toBe(3);
      expect((await command(file, ['--apply', '--confirm', '0'.repeat(64)])).code).toBe(1);
      expect((await command(file, ['--apply', '--confirm', result.confirmation], '2024-01-02')).code).toBe(1);
      expect((await command(file, ['--apply', '--confirm', result.confirmation], '2024-01-01', ['--category', 'waitlist'])).code).toBe(1);
      const applied = await command(file, ['--apply', '--confirm', result.confirmation]);
      expect(applied.code).toBe(0);
      expect(JSON.parse(applied.stdout).mode).toBe('applied');
      expect(count(db, 'waitlist')).toBe(2);
      expect(count(db, 'contacts')).toBe(1);
      expect(count(db, legacy ? 'page_views' : 'daily_views')).toBe(2);
      expect((await command(file, ['--apply', '--confirm', result.confirmation])).code).toBe(1);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test('changed rows and a writer racing apply invalidate the entire preview', async () => {
  const { dir, file, db } = setup(false);
  try {
    const preview = JSON.parse((await command(file)).stdout);
    db.exec("UPDATE contacts SET message = 'changed' WHERE id = 1");
    expect((await command(file, ['--apply', '--confirm', preview.confirmation])).code).toBe(1);
    const next = JSON.parse((await command(file)).stdout);
    db.exec('BEGIN IMMEDIATE');
    db.exec("INSERT INTO waitlist VALUES (4, 'racing', '2020-01-01 00:00:00')");
    const running = command(file, ['--apply', '--confirm', next.confirmation]);
    db.exec('COMMIT');
    expect((await running).code).toBe(1);
    expect(count(db, 'waitlist')).toBe(4);
    expect(count(db, 'contacts')).toBe(2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('delete failure rolls back all selected categories', async () => {
  const { dir, file, db } = setup(false);
  try {
    db.exec("CREATE TRIGGER block_waitlist BEFORE DELETE ON waitlist BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    const preview = JSON.parse((await command(file)).stdout);
    expect((await command(file, ['--apply', '--confirm', preview.confirmation])).code).toBe(1);
    expect(count(db, 'contacts')).toBe(2);
    expect(count(db, 'daily_views')).toBe(3);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('schema changes invalidate the preview', async () => {
  const { dir, file, db } = setup(false);
  try {
    const preview = JSON.parse((await command(file)).stdout);
    db.exec('CREATE INDEX contact_time ON contacts(created_at)');
    expect((await command(file, ['--apply', '--confirm', preview.confirmation])).code).toBe(1);
    expect(count(db, 'contacts')).toBe(2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('trigger side effects are rolled back', async () => {
  const { dir, file, db } = setup(false);
  try {
    db.exec("CREATE TRIGGER extra_delete AFTER DELETE ON contacts BEGIN DELETE FROM waitlist WHERE id = 2; END");
    const preview = JSON.parse((await command(file)).stdout);
    expect((await command(file, ['--apply', '--confirm', preview.confirmation])).code).toBe(1);
    expect(count(db, 'waitlist')).toBe(3);
    expect(count(db, 'contacts')).toBe(2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('preview never creates WAL files and refuses a live WAL', async () => {
  const { dir, file, db } = setup(false);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec("INSERT INTO contacts VALUES (3, 'wal-data', '2022-01-01 00:00:00')");
    expect((await command(file)).code).toBe(1);
    db.close();
    const files = readdirSync(dir);
    const preview = await command(file);
    expect(preview.code).toBe(0);
    expect(readdirSync(dir)).toEqual(files);
    expect(JSON.parse(preview.stdout).categories.contacts.eligible).toBe(2);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('invalid inputs and missing databases fail without creating files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-test-'));
  try {
    const file = join(dir, 'missing.db');
    expect((await command(file)).code).toBe(1);
    expect((await command(file, [], '2024-02-30')).code).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
