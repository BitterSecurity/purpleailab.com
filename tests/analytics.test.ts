import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Use a private working directory per process: the application opens its DB relative to cwd.
for (const legacy of [false, true]) {
  test(`only consented totals are stored (legacy database: ${legacy})`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'site-consent-'));
    const file = join(cwd, 'data/purpleailab.db');
    try {
      if (legacy) {
        mkdirSync(join(cwd, 'data'));
        const db = new Database(file);
        db.run('CREATE TABLE page_views (id INTEGER PRIMARY KEY, path TEXT NOT NULL)');
        db.run("INSERT INTO page_views VALUES (1, '/old')");
        db.close();
      }
      const src = join(import.meta.dir, '../src');
      const child = Bun.spawn([process.execPath, '-e', `
        import { analytics } from ${JSON.stringify(join(src, 'routes/analytics.ts'))};
        import { getStats } from ${JSON.stringify(join(src, 'db.ts'))};
        const post = async (body, headers = {}) => {
          const res = await analytics.request('/track', { method: 'POST', body,
            headers: { 'content-type': 'application/json', 'user-agent': 'private', ...headers } });
          if (res.status !== 204) throw Error(String(res.status));
        };
        for (const body of ['{', 'null', '{}', '{"path":"/old"}', '{"consent":false}', '{"consent":"true"}']) await post(body);
        const allow = JSON.stringify({ consent: true, path: '/private', referrer: 'sensitive' });
        await post(allow, { DNT: '1' });
        await post(allow, { 'Sec-GPC': '1' });
        const before = getStats().views_count;
        await post(allow);
        await post(allow);
        console.log(JSON.stringify([before, getStats().views_count]));
      `], { cwd, stdout: 'pipe', stderr: 'inherit' });
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stdout).json()).toEqual(legacy ? [1, 3] : [0, 2]);
      const db = new Database(file, { readonly: true });
      try {
        const rows = db.query('SELECT * FROM daily_views').all() as { day: string; views: number }[];
        expect(rows.reduce((n, row) => n + row.views, 0)).toBe(2);
        for (const row of rows) expect(Object.keys(row)).toEqual(['day', 'views']);
        if (legacy) expect(db.query('SELECT * FROM page_views').all()).toEqual([{ id: 1, path: '/old' }]);
      } finally { db.close(); }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}
