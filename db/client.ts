/**
 * PostgreSQL connection pool for Deno Deploy.
 *
 * Uses the DATABASE_URL environment variable (standard Postgres connection string).
 * On Deno Deploy, this typically points to a Neon, Supabase, or similar managed Postgres.
 *
 * Connection string format:
 *   postgres://user:password@host:port/database?sslmode=require
 */

import postgres from "postgres";

const DATABASE_URL = Deno.env.get("DATABASE_URL");

if (!DATABASE_URL) {
  console.warn("⚠️ DATABASE_URL not set — database operations will fail");
} else {
  // Log connection target without credentials
  try {
    const dbUrl = new URL(DATABASE_URL);
    console.log(
      `🔌 Database: connecting to ${dbUrl.hostname}:${dbUrl.port || 5432}/${
        dbUrl.pathname.slice(1)
      } (pool max=8, connect_timeout=10s)`,
    );
  } catch {
    console.log(
      "🔌 Database: connecting (URL parse failed, but DATABASE_URL is set)",
    );
  }
}

/**
 * Shared Postgres connection pool.
 *
 * postgres.js manages connection pooling automatically.
 * On Deno Deploy, keep max connections low since serverless
 * instances share the same database.
 */
const sql = postgres(DATABASE_URL || "", {
  max: 8,
  idle_timeout: 20,
  connect_timeout: 10,
  onnotice: () => {},
});

export default sql;
