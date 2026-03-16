#!/usr/bin/env -S deno run --allow-net --allow-env --allow-read
/**
 * Import data from a SQLite dump (.sql file with INSERT statements) into PostgreSQL.
 *
 * Usage:
 *   deno task import-data                          # reads scripts/data.sql
 *   deno task import-data path/to/dump.sql         # reads custom path
 *
 * The .sql data file should be gitignored — only this script is committed.
 *
 * What it does:
 *   1. Reads the SQL dump file
 *   2. Parses INSERT INTO ... VALUES(...) statements
 *   3. Converts SQLite types to PostgreSQL (booleans, timestamps, escaped strings)
 *   4. Inserts rows using parameterized queries inside a transaction
 *   5. Resets PostgreSQL SERIAL sequences to match imported IDs
 */

import sql from "../db/client.ts";

// ---------------------------------------------------------------------------
// SQLite INSERT parser
// ---------------------------------------------------------------------------

interface ParsedInsert {
  table: string;
  values: (string | number | null)[];
}

/**
 * Parse a single SQLite INSERT statement into table name + values array.
 * Handles: strings with escaped quotes ('it''s'), numbers, NULL,
 * and the replace(replace('...','\r',char(13)),'\n',char(10)) pattern.
 */
function parseSqliteInsert(line: string): ParsedInsert | null {
  // Match: INSERT INTO tablename VALUES(...)
  const match = line.match(
    /^INSERT\s+INTO\s+(\w+)\s+VALUES\s*\((.+)\)\s*;?\s*$/i,
  );
  if (!match) return null;

  const table = match[1];
  const rawValues = match[2];

  const values: (string | number | null)[] = [];
  let i = 0;

  while (i < rawValues.length) {
    // Skip whitespace and commas
    while (
      i < rawValues.length && (rawValues[i] === " " || rawValues[i] === ",")
    ) i++;
    if (i >= rawValues.length) break;

    if (rawValues.substring(i, i + 4).toUpperCase() === "NULL") {
      values.push(null);
      i += 4;
    } else if (rawValues[i] === "'") {
      // String literal — handle escaped quotes ('')
      i++; // skip opening quote
      let str = "";
      while (i < rawValues.length) {
        if (rawValues[i] === "'" && rawValues[i + 1] === "'") {
          str += "'";
          i += 2;
        } else if (rawValues[i] === "'") {
          i++; // skip closing quote
          break;
        } else {
          str += rawValues[i];
          i++;
        }
      }
      values.push(str);
    } else if (rawValues.substring(i).startsWith("replace(replace(")) {
      // Handle: replace(replace('...','\r',char(13)),'\n',char(10))
      // Find the inner string
      const replStart = rawValues.indexOf("'", i);
      if (replStart === -1) {
        i++;
        continue;
      }
      let j = replStart + 1;
      let innerStr = "";
      while (j < rawValues.length) {
        if (rawValues[j] === "'" && rawValues[j + 1] === "'") {
          innerStr += "'";
          j += 2;
        } else if (rawValues[j] === "'") {
          j++;
          break;
        } else {
          innerStr += rawValues[j];
          j++;
        }
      }
      // The replace calls convert \r\n markers to actual CR/LF
      innerStr = innerStr.replace(/\\r/g, "\r").replace(/\\n/g, "\n");
      values.push(innerStr);
      // Skip past the closing parens of the replace() calls
      let depth = 0;
      while (i < rawValues.length) {
        if (rawValues[i] === "(") depth++;
        if (rawValues[i] === ")") {
          depth--;
          if (depth <= 0) {
            i++;
            break;
          }
        }
        i++;
      }
    } else {
      // Number (integer or float)
      let numStr = "";
      while (
        i < rawValues.length && rawValues[i] !== "," && rawValues[i] !== ")"
      ) {
        numStr += rawValues[i];
        i++;
      }
      numStr = numStr.trim();
      const num = numStr.includes(".")
        ? parseFloat(numStr)
        : parseInt(numStr, 10);
      values.push(isNaN(num) ? numStr : num);
    }
  }

  return { table, values };
}

// ---------------------------------------------------------------------------
// Table column definitions (matching PostgreSQL schema order)
// ---------------------------------------------------------------------------

// Column names in the order they appear in the SQLite CREATE TABLE / INSERT VALUES
const TABLE_COLUMNS: Record<string, string[]> = {
  users: [
    "id",
    "email",
    "name",
    "created_at",
    "updated_at",
    "system_prompt",
    "volume_id",
    "volume_region",
    "sandbox_snapshot",
    "volume_slug",
    "sandbox_id",
    "status",
    "is_admin",
  ],
  scheduled_tasks: [
    "id",
    "user_id",
    "title",
    "description",
    "next_run_at",
    "schedule_description",
    "is_recurring",
    "status",
    "created_at",
    "updated_at",
  ],
  sandbox_executions: [
    "id",
    "user_id",
    "trigger_type",
    "trigger_id",
    "status",
    "turns",
    "cost_usd",
    "elapsed_ms",
    "error_message",
    "created_at",
    "completed_at",
  ],
  email_dedup: ["fingerprint", "created_at", "status"],
  magic_tokens: [
    "id",
    "user_id",
    "token",
    "expires_at",
    "used_at",
    "created_at",
  ],
  sessions: ["id", "user_id", "token", "expires_at", "created_at"],
  pending_emails: [
    "id",
    "user_id",
    "subject",
    "body",
    "attachments_json",
    "created_at",
  ],
  email_verification_tokens: [
    "id",
    "user_id",
    "token",
    "expires_at",
    "used_at",
    "created_at",
  ],
};

// Columns that are BOOLEAN in PostgreSQL but INTEGER (0/1) in SQLite
const BOOLEAN_COLUMNS = new Set(["is_admin", "is_recurring"]);

// Columns that don't exist in PostgreSQL schema (SQLite-only)
const SKIP_COLUMNS = new Set(["system_prompt"]);

// Primary key / unique column to use for ON CONFLICT upsert per table
const CONFLICT_COLUMNS: Record<string, string> = {
  users: "id",
  pending_emails: "id",
  email_verification_tokens: "id",
  scheduled_tasks: "id",
  sandbox_executions: "id",
  magic_tokens: "id",
  sessions: "id",
  email_dedup: "fingerprint",
};

// Tables with SERIAL primary keys that need sequence resets
const SERIAL_TABLES = [
  "users",
  "scheduled_tasks",
  "sandbox_executions",
  "magic_tokens",
  "sessions",
  "pending_emails",
  "email_verification_tokens",
];

// ---------------------------------------------------------------------------
// Import logic
// ---------------------------------------------------------------------------

// Insert order respects foreign key constraints
const INSERT_ORDER = [
  "users",
  "pending_emails",
  "email_verification_tokens",
  "scheduled_tasks",
  "sandbox_executions",
  "magic_tokens",
  "sessions",
  "email_dedup",
];

async function importData(filePath: string) {
  console.log(`📂 Reading ${filePath}...`);
  const content = await Deno.readTextFile(filePath);
  const lines = content.split("\n");

  // Parse all INSERT statements, grouped by table
  const inserts: Record<string, ParsedInsert[]> = {};
  for (const table of INSERT_ORDER) inserts[table] = [];

  let skippedTables = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("INSERT INTO")) continue;

    // Skip sqlite_sequence inserts
    if (trimmed.includes("sqlite_sequence")) continue;

    const parsed = parseSqliteInsert(trimmed);
    if (!parsed) {
      console.warn(`⚠️  Could not parse: ${trimmed.substring(0, 80)}...`);
      continue;
    }

    if (!inserts[parsed.table]) {
      skippedTables++;
      continue;
    }
    inserts[parsed.table].push(parsed);
  }

  if (skippedTables > 0) {
    console.log(`⏭️  Skipped ${skippedTables} inserts for unknown tables`);
  }

  // Print summary of what we'll import
  console.log("\n📊 Data to import:");
  for (const table of INSERT_ORDER) {
    if (inserts[table].length > 0) {
      console.log(`   ${table}: ${inserts[table].length} rows`);
    }
  }

  // Run inside a transaction
  console.log("\n🔄 Starting import transaction...");
  await sql.begin(async (tx) => {
    for (const table of INSERT_ORDER) {
      const rows = inserts[table];
      if (rows.length === 0) continue;

      const columns = TABLE_COLUMNS[table];
      if (!columns) {
        console.warn(`⚠️  No column definition for table: ${table}`);
        continue;
      }

      for (const row of rows) {
        // Build column→value map, converting types as needed
        const pgColumns: string[] = [];
        const pgValues: (string | number | boolean | null)[] = [];

        for (let ci = 0; ci < columns.length && ci < row.values.length; ci++) {
          const col = columns[ci];
          if (SKIP_COLUMNS.has(col)) continue;

          let val = row.values[ci];

          // Convert SQLite INTEGER booleans to PostgreSQL BOOLEAN
          if (BOOLEAN_COLUMNS.has(col)) {
            val = val === 1 || val === "1"
              ? true as unknown as number
              : false as unknown as number;
          }

          // Convert empty string to null for nullable fields
          if (
            val === "" &&
            (col === "volume_id" || col === "volume_slug" ||
              col === "sandbox_id")
          ) {
            val = null;
          }

          pgColumns.push(col);
          pgValues.push(val as string | number | boolean | null);
        }

        // Use sql.unsafe for dynamic column names, but parameterize values
        const placeholders = pgValues.map((_, i) => `$${i + 1}`).join(", ");
        const colNames = pgColumns.map((c) => `"${c}"`).join(", ");

        // Build upsert: for tables with a primary key, update all columns on conflict
        // so that referenced rows are guaranteed to exist for foreign keys
        const conflictCol = CONFLICT_COLUMNS[table];
        let query: string;
        if (conflictCol) {
          const updateCols = pgColumns
            .filter((c) => c !== conflictCol)
            .map((c) => `"${c}" = EXCLUDED."${c}"`)
            .join(", ");
          query =
            `INSERT INTO ${table} (${colNames}) VALUES (${placeholders}) ON CONFLICT ("${conflictCol}") DO UPDATE SET ${updateCols}`;
        } else {
          query = `INSERT INTO ${table} (${colNames}) VALUES (${placeholders})`;
        }

        await tx.unsafe(query, pgValues);
      }

      console.log(`   ✅ ${table}: ${rows.length} rows inserted`);
    }

    // Reset sequences
    console.log("\n🔢 Resetting sequences...");
    for (const table of SERIAL_TABLES) {
      const seqName = `${table}_id_seq`;
      await tx.unsafe(
        `SELECT setval('${seqName}', COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1, false)`,
      );
    }
    console.log("   ✅ Sequences reset");
  });

  console.log("\n🎉 Import complete!");

  // Verify
  console.log("\n📋 Verification:");
  for (const table of INSERT_ORDER) {
    const result = await sql.unsafe(`SELECT COUNT(*) as count FROM ${table}`);
    console.log(`   ${table}: ${result[0].count} rows`);
  }

  await sql.end();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const filePath = Deno.args[0] ||
  new URL("./data.sql", import.meta.url).pathname;

try {
  await importData(filePath);
} catch (err) {
  console.error("❌ Import failed:", err);
  await sql.end();
  Deno.exit(1);
}
