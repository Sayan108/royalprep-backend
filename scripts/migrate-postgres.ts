import "dotenv/config";
import pg from "pg";
import { logMigrations, migratePostgres } from "../src/migratePostgres.js";

if (!process.env.DATABASE_URL)
  throw Error("Set DATABASE_URL before applying PostgreSQL migrations.");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  logMigrations(await migratePostgres(pool));
} finally {
  await pool.end();
}
