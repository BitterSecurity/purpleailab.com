import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const categories = {
  analytics: { table: 'page_views', time: 'created_at' },
  counters: { table: 'daily_views', time: 'day' },
  waitlist: { table: 'waitlist', time: 'created_at' },
  contacts: { table: 'contacts', time: 'created_at' },
} as const;
type Category = keyof typeof categories;

type Options = { path: string; before: string; selected: Category[]; apply: boolean; confirm?: string };

function dateValue(value: unknown, dayOnly: boolean): number | null {
  if (typeof value !== 'string') return null;
  if (!dayOnly && !/^(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)$/.test(value)) return null;
  const match = dayOnly
    ? /^(\d{4}-\d{2}-\d{2})$/.exec(value)
    : /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z)?$/.exec(value);
  if (!match) return null;
  const normalized = dayOnly ? `${match[1]}T00:00:00.000Z` : `${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(3, '0')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && new Date(ms).toISOString() === normalized ? ms : null;
}

function parseArgs(args: string[]): Options {
  let path: string | undefined, before: string | undefined, confirm: string | undefined;
  let apply = false;
  const selected: Category[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply' && !apply) { apply = true; continue; }
    if (!['--db', '--before', '--category', '--confirm'].includes(arg) || i + 1 >= args.length) throw Error('Invalid arguments');
    const value = args[++i];
    if (arg === '--db' && path === undefined) path = value;
    else if (arg === '--before' && before === undefined) before = value;
    else if (arg === '--confirm' && confirm === undefined) confirm = value;
    else if (arg === '--category' && Object.hasOwn(categories, value) && !selected.includes(value as Category)) selected.push(value as Category);
    else throw Error('Invalid or duplicate argument');
  }
  if (!path || !before || dateValue(before, true) === null || selected.length === 0 || apply !== (confirm !== undefined) || (confirm !== undefined && !/^[a-f0-9]{64}$/.test(confirm))) throw Error('Invalid arguments');
  selected.sort();
  return { path: realpathSync(path), before, selected, apply, confirm };
}

function run(options: Options): void {
  const identity = statSync(options.path, { bigint: true });
  if (!identity.isFile()) throw Error('Database must be a regular file');
  // Immutable mode prevents SQLite from creating WAL/SHM files during a preview.
  // It cannot read a live journal, so previews require a stopped, checkpointed DB.
  const hasSidecars = () => ['-wal', '-shm', '-journal'].some(suffix => existsSync(options.path + suffix));
  if (!options.apply && hasSidecars()) throw Error('Database must be stopped and checkpointed');
  const db = options.apply
    ? new Database(options.path, { readwrite: true, create: false })
    : new Database(`${pathToFileURL(options.path).href}?immutable=1`, 0x41); // READONLY | URI
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(options.apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const hash = createHash('sha256');
      const feed = (value: unknown) => { const encoded = JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? { integer: item.toString() } : item); hash.update(`${Buffer.byteLength(encoded)}:`).update(encoded); };
      feed(['retention-v1', options.path, identity.dev.toString(), identity.ino.toString(), options.before, options.selected]);
      // Bind triggers, indexes and foreign-key definitions as well as table schemas.
      feed(db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all());
      const cutoff = dateValue(options.before, true)!;
      const results: Record<string, { eligible: number; invalid: number }> = {};
      const deletions: { table: string; ids: bigint[] }[] = [];
      for (const category of options.selected) {
        const { table, time } = categories[category];
        const schema = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | null;
        feed([category, schema?.sql ?? null]);
        const result = results[category] = { eligible: 0, invalid: 0 };
        const ids: bigint[] = [];
        if (schema) {
          const columns = db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[];
          if (!columns.some(column => column.name === time) || columns.some(column => column.name.toLowerCase() === 'rowid')) throw Error('Unsupported table schema');
          // Encode integer values as decimal text before crossing the SQLite/JS boundary,
          // preserving all 64 bits. Keep SQLite's storage class in the digest as well.
          const fields = columns.flatMap(({ name }, index) => {
            const col = `\"${name.replaceAll('\"', '\"\"')}\"`;
            return [`typeof(${col}) AS type_${index}`, `CASE WHEN typeof(${col}) = 'integer' THEN CAST(${col} AS TEXT) ELSE ${col} END AS value_${index}`];
          });
          const rows = db.query(`SELECT CAST(rowid AS TEXT) AS rid, \"${time}\" AS timestamp, ${fields.join(', ')} FROM \"${table}\" ORDER BY rowid`).iterate() as Iterable<Record<string, unknown>>;
          for (const row of rows) {
            feed(row);
            const timestamp = dateValue(row.timestamp, category === 'counters');
            if (timestamp === null) result.invalid++;
            else if (timestamp < cutoff) {
              if (typeof row.rid !== 'string' || !/^-?\d+$/.test(row.rid)) throw Error('Unsupported row identifier');
              result.eligible++;
              ids.push(BigInt(row.rid));
            }
          }
        }
        deletions.push({ table, ids });
      }
      const token = hash.digest('hex');
      const current = statSync(options.path, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw Error('Database changed');
      if (!options.apply && (hasSidecars() || current.size !== identity.size || current.mtimeNs !== identity.mtimeNs || current.ctimeNs !== identity.ctimeNs)) throw Error('Database changed during preview');
      if (options.apply) {
        if (token !== options.confirm) throw Error('Confirmation does not match current preview');
        for (const { table, ids } of deletions) {
          if (ids.length === 0) continue;
          const statement = db.query(`DELETE FROM "${table}" WHERE rowid = ?`);
          const changes = db.query('SELECT total_changes() AS n');
          for (const id of ids) {
            const before = changes.get() as { n: number };
            const deleted = statement.run(id);
            const after = changes.get() as { n: number };
            if (deleted.changes !== 1 || after.n - before.n !== 1) throw Error('Unexpected deletion side effect');
          }
        }
      }
      db.exec('COMMIT');
      console.log(JSON.stringify({ mode: options.apply ? 'applied' : 'preview', before: options.before, categories: results, confirmation: token }));
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}

try { run(parseArgs(process.argv.slice(2))); }
catch { console.error('Retention failed: invalid arguments, database, or stale confirmation; no deletion was committed.'); process.exitCode = 1; }
