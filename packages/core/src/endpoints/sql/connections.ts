/**
 * SQL Server's native backup in the module "Databases" (docs/DATABASES.md 16 "D5 SQL Server"):
 * a connection per machine and instance. The settings of a backup job (`sql`, W2a) turn into
 * such connections, and the machine's `config.sql`, which agents 0.5.x read, is made from them
 * again. Pure: the API reads and writes the rows.
 */
import {
  type SqlDatabaseRef,
  type SqlSettings,
  type SqlVerifySettings,
  sqlInstanceSelected,
} from "./settings.js";

/** The parts of a connection the native backup reads. */
export interface SqlServerConnectionSettings {
  instance: string;
  selection: { mode: "all" | "selected"; names: string[]; exclude: string[] };
  sqlOptions: { stagingDir?: string; verify?: SqlVerifySettings } | null;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function refsOf(refs: readonly SqlDatabaseRef[], instance: string): string[] {
  const names: string[] = [];
  for (const ref of refs) {
    if (
      (ref.instance === undefined || same(ref.instance, instance)) &&
      !names.some((name) => same(name, ref.name))
    ) {
      names.push(ref.name);
    }
  }
  return names;
}

/**
 * The connections a job's settings stand for on one machine: one per instance of its inventory
 * that the settings select, with the databases and exceptions of that instance. None when the
 * native backup is off.
 */
export function sqlServerConnectionsOf(
  settings: SqlSettings | null | undefined,
  instances: readonly string[],
): SqlServerConnectionSettings[] {
  if (!settings?.enabled) {
    return [];
  }
  const options: SqlServerConnectionSettings["sqlOptions"] = {
    ...(settings.stagingDir ? { stagingDir: settings.stagingDir } : {}),
    ...(settings.verify ? { verify: { ...settings.verify } } : {}),
  };
  return instances
    .filter((instance) => sqlInstanceSelected(settings, instance))
    .map((instance) => ({
      instance,
      selection:
        settings.databases === "all"
          ? { mode: "all", names: [], exclude: refsOf(settings.exclude, instance) }
          : {
              mode: "selected",
              names: refsOf(settings.databases, instance),
              exclude: refsOf(settings.exclude, instance),
            },
      sqlOptions: Object.keys(options).length > 0 ? options : null,
    }));
}

/**
 * The machine's `config.sql` made from its connections "with the job" (the settings agents 0.5.x
 * read). `known` are the databases each instance has now (endpoint_sql_databases): a connection
 * with a list of databases next to one with all of them cannot be said in one setting of the
 * agent, so the list turns into exceptions of the others it knows. A database that comes later
 * is then backed up rather than missed. Null without a connection.
 */
export function sqlSettingsOfConnections(
  connections: readonly SqlServerConnectionSettings[],
  known: ReadonlyMap<string, readonly string[]> = new Map(),
): SqlSettings | null {
  if (connections.length === 0) {
    return null;
  }
  const ordered = [...connections].sort((a, b) =>
    a.instance.toLowerCase().localeCompare(b.instance.toLowerCase()),
  );
  const exclude: SqlDatabaseRef[] = [];
  const allMode = ordered.every((connection) => connection.selection.mode === "all");
  const everySelected = ordered.every((connection) => connection.selection.mode === "selected");
  for (const connection of ordered) {
    for (const name of connection.selection.exclude) {
      exclude.push({ instance: connection.instance, name });
    }
  }
  let databases: SqlSettings["databases"] = "all";
  if (everySelected) {
    databases = ordered.flatMap((connection) =>
      connection.selection.names.map((name) => ({ instance: connection.instance, name })),
    );
  } else if (!allMode) {
    for (const connection of ordered) {
      if (connection.selection.mode !== "selected") {
        continue;
      }
      const knownHere = [...known.entries()].find(([instance]) =>
        same(instance, connection.instance),
      )?.[1];
      for (const name of knownHere ?? []) {
        if (
          !connection.selection.names.some((chosen) => same(chosen, name)) &&
          !exclude.some((ref) => ref.instance === connection.instance && same(ref.name, name))
        ) {
          exclude.push({ instance: connection.instance, name });
        }
      }
    }
  }
  const stagingDir = ordered.find((connection) => connection.sqlOptions?.stagingDir)?.sqlOptions
    ?.stagingDir;
  const verify = ordered.find((connection) => connection.sqlOptions?.verify)?.sqlOptions?.verify;
  return {
    enabled: true,
    mode: "alongside",
    instances: ordered.map((connection) => connection.instance),
    databases,
    exclude,
    ...(stagingDir ? { stagingDir } : {}),
    ...(verify ? { verify: { ...verify } } : {}),
  };
}

/** A native connection's name: the machine and, for a named instance, the instance. */
export function sqlServerConnectionName(hostname: string, instance: string): string {
  return same(instance, "MSSQLSERVER") ? hostname : `${hostname}\\${instance}`;
}
