import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { newDb } from "pg-mem";
import { migratePostgres } from "./migratePostgres.js";

test("migrations initialize every table and preserve data on redeployment", async () => {
  const db = newDb({ noAstCoverageCheck: true });
  db.public.registerFunction({
    name: "pg_advisory_xact_lock", args: ["integer"], returns: "integer",
    implementation: () => 1,
  });
  db.public.registerFunction({
    name: "jsonb_typeof", args: ["jsonb"], returns: "text",
    implementation: (value) => (Array.isArray(value) ? "array" : typeof value),
  });
  db.public.registerFunction({
    name: "jsonb_array_length", args: ["jsonb"], returns: "integer",
    implementation: (value) => value.length,
  });
  db.public.registerFunction({
    name: "md5", args: ["text"], returns: "text",
    implementation: (value) => createHash("md5").update(value).digest("hex"),
  });
  db.public.registerFunction({
    name: "to_char", args: ["date", "text"], returns: "text",
    implementation: (value: Date) => value.toISOString().slice(0, 10),
  });
  // pg-mem does not generate PostgreSQL's names for inline constraints.
  db.public.interceptQueries((query) => {
    let adapted = query;
    if (query.startsWith("CREATE TABLE questions (")) {
      adapted = adapted
        .replace("options jsonb NOT NULL CHECK", "options jsonb NOT NULL CONSTRAINT questions_options_check CHECK")
        .replace("correct integer NOT NULL CHECK", "correct integer NOT NULL CONSTRAINT questions_correct_check CHECK");
    } else if (query.startsWith("CREATE TABLE student_practice_answers (")) {
      adapted = adapted
        .replace("selected_option integer NOT NULL CHECK", "selected_option integer NOT NULL CONSTRAINT student_practice_answers_selected_option_check CHECK")
        .replace("correct_option integer NOT NULL CHECK", "correct_option integer NOT NULL CONSTRAINT student_practice_answers_correct_option_check CHECK");
    }
    if (adapted !== query) {
      db.public.none(adapted);
      return [];
    }
    return null;
  });
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  try {
    const migrationsUrl = new URL("../migrations/", import.meta.url);
    const files = (await readdir(migrationsUrl))
      .filter((file) => /^\d+_[a-z0-9_]+\.sql$/.test(file))
      .sort();
    assert.deepEqual(await migratePostgres(pool), files.map((file) => file.slice(0, -4)));
    for (const file of files) {
      const sql = await readFile(new URL(file, migrationsUrl), "utf8");
      for (const match of sql.matchAll(/CREATE TABLE\s+([a-z_]+)/g)) {
        await pool.query(`SELECT 1 FROM ${match[1]} LIMIT 0`);
      }
    }
    await pool.query("INSERT INTO student_accounts (email) VALUES ($1)", ["student@example.com"]);
    assert.deepEqual(await migratePostgres(pool), []);
    assert.equal((await pool.query("SELECT email FROM student_accounts")).rows[0].email, "student@example.com");
    const firstSql = (await readFile(new URL(files[0], migrationsUrl), "utf8")).replace(/\r\n/g, "\n");
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    for (const sql of [firstSql, firstSql.replace(/\n/g, "\r\n")]) {
      await pool.query("UPDATE schema_migrations SET checksum = $1 WHERE name = $2", [hash(sql), files[0].slice(0, -4)]);
      assert.deepEqual(await migratePostgres(pool), []);
    }
    await pool.query("ALTER TABLE student_goal_events DROP COLUMN answered_at");
    await pool.query("DELETE FROM schema_migrations WHERE name = $1", ["023_goal_event_time"]);
    assert.deepEqual(await migratePostgres(pool), ["023_goal_event_time"]);
    await pool.query("SELECT answered_at FROM student_goal_events LIMIT 0");
    assert.equal((await pool.query("SELECT email FROM student_accounts")).rows[0].email, "student@example.com");
    await pool.query("UPDATE schema_migrations SET checksum = $1 WHERE name = $2", [hash(firstSql.replace("CREATE TABLE", "CREATE TEMP TABLE")), files[0].slice(0, -4)]);
    await assert.rejects(migratePostgres(pool), /has changed since it was applied/);
  } finally {
    await pool.end();
  }
});
