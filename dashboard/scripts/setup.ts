// Creates the database and tables from lib/schema.ts. Safe to run again.
// Dashboard tables are readable (requests also creatable) only by the owner's
// own account, OWNER_USER_ID; ops tables only by keys. With SETUP_KEY_STDIN=1
// the setup key is read from stdin, so it never sits in this process's environment.

import { AppwriteException, Client, TablesDB } from "node-appwrite";
import { DATABASE_ID, OPS_TABLES, TABLES as DASHBOARD_TABLES, type ColumnSpec } from "../lib/schema";

// SETUP_SCHEMA=ops sets up the private ops project; otherwise the dashboard.
const OPS = process.env.SETUP_SCHEMA === "ops";
const TABLES = OPS ? OPS_TABLES : DASHBOARD_TABLES;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Run from the app folder so .env.local loads.`);
  return value;
}

const key = process.env.SETUP_KEY_STDIN === "1" ? (await (async () => { let t = ""; for await (const chunk of process.stdin) t += chunk; return t; })()).trim() : env("APPWRITE_API_KEY");
if (!key) throw new Error("No setup key given.");
const ownerId = OPS ? null : env("OWNER_USER_ID");
if (ownerId && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(ownerId)) throw new Error("OWNER_USER_ID is not a valid id.");

const client = new Client().setEndpoint(env("APPWRITE_ENDPOINT")).setProject(env("APPWRITE_PROJECT_ID")).setKey(key);
const tables = new TablesDB(client);

const isNotFound = (error: unknown) => error instanceof AppwriteException && error.code === 404;

async function exists(read: () => Promise<unknown>): Promise<boolean> {
  try {
    await read();
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function addColumn(tableId: string, column: ColumnSpec): Promise<void> {
  const base = { databaseId: DATABASE_ID, tableId, key: column.key, required: column.required };
  if (column.type === "varchar") {
    await tables.createVarcharColumn({ ...base, size: column.size });
  } else {
    await tables.createBooleanColumn({ ...base, xdefault: column.required ? undefined : column.default });
  }
}

async function main(): Promise<void> {
  if (!(await exists(() => tables.get({ databaseId: DATABASE_ID })))) {
    await tables.create({ databaseId: DATABASE_ID, name: "Main" });
    console.log(`created database ${DATABASE_ID}`);
  }

  for (const table of TABLES) {
    const ids = { databaseId: DATABASE_ID, tableId: table.id };
    const permissions = !ownerId || !table.owner ? [] : table.owner === "read" ? [`read("user:${ownerId}")`] : [`read("user:${ownerId}")`, `create("user:${ownerId}")`];
    if (!(await exists(() => tables.getTable(ids)))) {
      await tables.createTable({ ...ids, name: table.name, permissions, rowSecurity: false });
      console.log(`created table ${table.id}`);
    } else {
      // Enforce the permissions on every run, so an older table cannot keep wider access.
      await tables.updateTable({ ...ids, name: table.name, permissions, rowSecurity: false });
    }
    for (const column of table.columns) {
      if (!(await exists(() => tables.getColumn({ ...ids, key: column.key })))) {
        await addColumn(table.id, column);
        console.log(`created column ${table.id}.${column.key}`);
      }
    }
  }
  console.log("setup done");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
