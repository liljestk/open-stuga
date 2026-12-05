import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_SCHEMA } from "./configuration-files.mjs";

/** Generate SQL for an offline restore. This module never connects to PostgreSQL. */
export function restoreArchiveGenerationSql({ database, expectedGeneration, schema = DEFAULT_SCHEMA }) {
  if (typeof database !== "string" || !database || database.includes("\0") || Buffer.byteLength(database) > 63) {
    throw new Error("Supply the restored PostgreSQL database name");
  }
  if (typeof schema !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/u.test(schema)) {
    throw new Error("Supply a valid telemetry schema name");
  }
  if (typeof expectedGeneration !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(expectedGeneration)) {
    throw new Error("Supply the archive generation UUID read from the restored database");
  }
  const databaseHex = Buffer.from(database, "utf8").toString("hex");
  const marker = `"${schema}"."stugu_archive_generation"`;
  return `BEGIN;
DO $archive_restore$
BEGIN
  IF current_database() <> convert_from(decode('${databaseHex}', 'hex'), 'UTF8') OR pg_is_in_recovery() THEN
    RAISE EXCEPTION 'Wrong database or restored server is still in recovery';
  END IF;
  UPDATE ${marker} SET generation = gen_random_uuid()
  WHERE id = 1 AND generation = '${expectedGeneration}'::UUID;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Archive generation changed or is missing. Recheck the isolated restore target';
  END IF;
END
$archive_restore$;
SELECT generation AS archive_generation FROM ${marker} WHERE id = 1;
COMMIT;
`;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const usage = "node scripts/stugu-backup/restore-archive-generation.mjs <target-database> <expected-generation> [schema]";
  try {
    if (args.length === 1 && args[0] === "--help") console.log(usage);
    else {
      if (args.length < 2 || args.length > 3) throw new Error(usage);
      const [database, expectedGeneration, schema] = args;
      process.stdout.write(restoreArchiveGenerationSql({ database, expectedGeneration, schema }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
