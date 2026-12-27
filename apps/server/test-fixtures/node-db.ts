/**
 * A database for a device node in the e2e lane (#371): the node is the
 * desktop's own embedded Postgres in real life, so a spec's node gets a
 * database of its own, never the host's.
 *
 *   tsx test-fixtures/node-db.ts create <name>          — create it and migrate
 *   tsx test-fixtures/node-db.ts seed <name> <host> <models-json>
 *                                                        — downloaded, enabled models: each a
 *                                                          bare id, or `{ id, parallel }`
 *   tsx test-fixtures/node-db.ts drop <name>
 *
 * `DATABASE_URL` names the host's database; the node's lives beside it on the
 * same server. Test-only: nothing in the server or the node imports this.
 */
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [command, name, host, ids] = process.argv.slice(2);
if (!command || !name || !/^loxaic_e2e_node_[a-z0-9_]+$/.test(name)) {
  console.error("usage: node-db.ts create|seed|drop loxaic_e2e_node_<suffix> …");
  process.exitCode = 2;
} else {
  const base = new URL(process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/loxaic");
  const admin = postgres(base.toString(), { max: 1, onnotice: () => undefined });
  const nodeUrl = new URL(base.toString());
  nodeUrl.pathname = `/${name}`;
  try {
    if (command === "create") {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const client = postgres(nodeUrl.toString(), { max: 1, onnotice: () => undefined });
      const here = path.dirname(fileURLToPath(import.meta.url));
      await migrate(drizzle(client), { migrationsFolder: path.resolve(here, "../../../packages/db/drizzle") });
      await client.end();
    } else if (command === "seed") {
      const list = JSON.parse(ids ?? "[]") as (string | { id: string; parallel?: number })[];
      const client = postgres(nodeUrl.toString(), { max: 1, onnotice: () => undefined });
      for (const entry of list) {
        const { id, parallel } = typeof entry === "string" ? { id: entry, parallel: undefined } : entry;
        const settings = parallel === undefined ? {} : { parallel };
        await client`
          INSERT INTO local_models (id, host_id, repo, revision, quant, files, size_bytes, status, enabled, display_name, publisher, load_settings)
          VALUES (${id}, ${host ?? ""}, 'e2e/device', ${"0".repeat(40)}, 'Q4_K_M', '[]'::jsonb, 0, 'ready', true, ${id.split("/").pop() ?? id}, 'e2e', ${client.json(settings)})
          ON CONFLICT DO NOTHING`;
      }
      await client.end();
    } else if (command === "drop") {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}
