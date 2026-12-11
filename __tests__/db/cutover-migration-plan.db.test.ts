/** Each migration after the baseline runs again on this Postgres as written, then rolls back. */
import { Client } from "pg";

import { renderMigrations } from "../../scripts/db/cutover-migration-plan";
import { assertDisposableDatabase } from "./guard";

const rendered = renderMigrations();

it.each(rendered.map((m) => [m.folder, m.sql]))(
  "%s applies inside its own transaction",
  async (_folder, sql) => {
    assertDisposableDatabase();
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      // Simple-protocol multi-statement query; ROLLBACK leaves the shared CI catalog as it was.
      await expect(
        client.query(sql.replace(/COMMIT;\s*$/, "ROLLBACK;")),
      ).resolves.toBeDefined();
    } finally {
      await client.end();
    }
  },
);
