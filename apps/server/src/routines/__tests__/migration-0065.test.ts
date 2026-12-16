import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { db, sql } from "@loxaic/db";

/**
 * Migration 0065 gives routines a mode. Every routine before it ran Manual,
 * so those keep Manual; only one made afterwards starts in Auto. Its
 * statements are run here as written, on a table of this suite's own shaped
 * like `routines` was before it, so the shared database's routines are left
 * alone.
 */
const statements = readFileSync(new URL("../../../../../packages/db/drizzle/0065_routine_permission_mode.sql", import.meta.url), "utf8")
  .split("--> statement-breakpoint")
  .map((s) =>
    s
      .split("\n")
      .filter((l) => !l.startsWith("--"))
      .join("\n")
      .trim()
      .replace(/;\s*$/, ""),
  )
  .filter((s) => s !== "");

describe("migration 0065's routine mode", () => {
  it("keeps every routine that exists in Manual, and starts a new one in Auto", async () => {
    const table = `mig65_routines_${randomUUID().replace(/-/g, "")}`;
    await db.execute(sql.raw(`CREATE TABLE "${table}" ("id" integer PRIMARY KEY, "name" text NOT NULL)`));
    try {
      await db.execute(sql.raw(`INSERT INTO "${table}" ("id", "name") VALUES (1, 'from before')`));

      for (const statement of statements) {
        await db.execute(sql.raw(statement.replaceAll('"routines"', `"${table}"`)));
      }
      await db.execute(sql.raw(`INSERT INTO "${table}" ("id", "name") VALUES (2, 'made after')`));

      const rows = await db.execute<{ id: number; permission_mode: string }>(
        sql.raw(`SELECT "id", "permission_mode" FROM "${table}" ORDER BY "id"`),
      );
      expect([...rows].map((r) => [r.id, r.permission_mode])).toEqual([
        [1, "manual"],
        [2, "auto"],
      ]);
    } finally {
      await db.execute(sql.raw(`DROP TABLE IF EXISTS "${table}"`));
    }
  });

  it("is run as more than one statement, each naming the routines table", () => {
    expect(statements.length).toBeGreaterThan(1);
    for (const s of statements) expect(s).toContain('"routines"');
  });
});
