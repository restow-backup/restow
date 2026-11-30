/**
 * SQLite backups and restores (docs/DATABASES.md 5.4, 16 "D5" S4): the names and paths a restore
 * may write to. The agent checks the same again (agent dbrun `ValidSQLiteName`) and never writes
 * over an existing file.
 */

/** A restored file's name: one plain name of at most 255 bytes, nothing Windows refuses. */
export function validSqliteFileName(name: string): boolean {
  return (
    name.length > 0 &&
    Buffer.byteLength(name, "utf8") <= 255 &&
    name !== "." &&
    name !== ".." &&
    name.trim() === name &&
    !name.endsWith(".") &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
    !/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(name)
  );
}

/** `<name>.restored-<UTC time><extension>`: `app.db` → `app.restored-20261130T101500Z.db`. */
export function defaultSqliteRestoreName(name: string, now: Date): string {
  const stamp = `${now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}Z`;
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const suffix = `.restored-${stamp}${extension}`;
  let base = stem;
  while (base.length > 0 && Buffer.byteLength(base + suffix, "utf8") > 255) {
    base = base.slice(0, -1);
  }
  return base + suffix;
}

export type SqliteRestoreTarget = { folder: string | null; name: string };

/**
 * Where a restore writes: a plain name (beside the source, or in the connection's folder) or an
 * absolute path (`/srv/app/data.db`, `C:\data\app.db`) whose folder exists on the executor's
 * machine. No `..`, no network path, no control character. Null when it is neither.
 */
export function parseSqliteRestoreTarget(value: string): SqliteRestoreTarget | null {
  const separator = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  if (separator < 0) {
    return validSqliteFileName(value) ? { folder: null, name: value } : null;
  }
  const folder = value.slice(0, separator) || "/";
  const name = value.slice(separator + 1);
  const absolute = value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
  const segments = folder.split(/[\\/]/);
  if (
    !absolute ||
    value.startsWith("//") ||
    value.startsWith("\\\\") ||
    Buffer.byteLength(folder, "utf8") > 4096 ||
    segments.some((segment) => segment === "." || segment === "..") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
    /[\u0000-\u001f\u007f]/.test(folder) ||
    !validSqliteFileName(name)
  ) {
    return null;
  }
  return { folder: /^[A-Za-z]:$/.test(folder) ? `${folder}\\` : folder, name };
}
