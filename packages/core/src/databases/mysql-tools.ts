import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type TransformCallback } from "node:stream";

/**
 * The MySQL and MariaDB programs of a backup and a restore (docs/DATABASES.md 5.3, 16 "D4"):
 * fixed argument lists, never a shell, the password only in an option file (0600, in the run's
 * private directory in memory) that is the only one the program reads (`--defaults-file`, so no
 * `/etc/my.cnf` or `~/.my.cnf` changes what it does). The programs reach the server only through
 * the executor's relay (`--protocol=SOCKET --socket=<relay>`, ./relay.ts).
 */

export type MysqlFamily = "mysql" | "mariadb";

/** One option value, quoted the way the option file parser reads it (backslash escapes). */
export function mysqlOptionValue(value: string): string {
  if (value.includes("\0")) {
    throw new Error("a NUL byte cannot be part of an option value");
  }
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replaceAll(String.fromCharCode(8), "\\b");
  return `"${escaped}"`;
}

/** The option file of a program: user, password and the relay's socket, nothing else. */
export function mysqlOptionFile(options: {
  user: string;
  password: string | null;
  socket: string;
}): string {
  return [
    "[client]",
    `user=${mysqlOptionValue(options.user)}`,
    ...(options.password !== null && options.password !== ""
      ? [`password=${mysqlOptionValue(options.password)}`]
      : []),
    `socket=${mysqlOptionValue(options.socket)}`,
    "protocol=SOCKET",
    // No LOAD DATA LOCAL: the client (`mysql`, `mariadb`, both read [mysql]) never sends a
    // local file. The dump programs have no such option and refuse a server's request for one.
    "[mysql]",
    "local-infile=0",
    "",
  ].join("\n");
}

/** Write the option file with mode 0600 into `dir` (the run's private directory). */
export async function writeMysqlOptionFile(
  dir: string,
  options: { user: string; password: string | null; socket: string },
): Promise<string> {
  const path = join(dir, `my-${Math.random().toString(36).slice(2, 10)}.cnf`);
  await writeFile(path, mysqlOptionFile(options), { mode: 0o600 });
  return path;
}

/** The environment of a program: nothing of the executor's own (HOME is the private directory). */
export function mysqlToolEnv(privateDir: string): Record<string, string> {
  return { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC", HOME: privateDir };
}

/** One schema, consistent for InnoDB, without `--databases` so it restores under another name. */
export function mysqlDumpArgs(optionFile: string, family: MysqlFamily, schema: string): string[] {
  return [
    `--defaults-file=${optionFile}`,
    "--single-transaction",
    "--quick",
    "--routines",
    "--events",
    "--triggers",
    "--hex-blob",
    "--default-character-set=utf8mb4",
    "--no-tablespaces",
    "--skip-add-locks",
    ...(family === "mysql" ? ["--set-gtid-purged=OFF", "--column-statistics=0"] : []),
    "--",
    schema,
  ];
}

/** MariaDB's users and grants (`--system=users`), the instance's "globals". */
export function mariadbUsersArgs(optionFile: string): string[] {
  return [
    `--defaults-file=${optionFile}`,
    "--system=users",
    "--skip-add-locks",
    "--default-character-set=utf8mb4",
  ];
}

/** The client into the new schema: stop at the first error, utf8mb4, large packets. */
export function mysqlRestoreArgs(optionFile: string, database: string): string[] {
  return [
    `--defaults-file=${optionFile}`,
    `--database=${database}`,
    "--default-character-set=utf8mb4",
    "--max-allowed-packet=1073741824",
    "--binary-mode",
    "--batch",
  ];
}

/**
 * The dump's file in the repository: PostgreSQL `postgresql/<name>.pgdump` and
 * `postgresql/globals.sql`, MySQL and MariaDB `<engine>/<name>.sql` and `<engine>/users.sql`.
 */
export function dbDumpFileName(engine: string, kind: "database" | "globals", name: string): string {
  const safe = name.replace(/[/\\]/g, "_");
  if (engine === "postgresql") {
    return kind === "globals" ? "postgresql/globals.sql" : `postgresql/${safe}.pgdump`;
  }
  if (engine === "sqlite") {
    // The copy itself, under the file's own name (D5, S4).
    return `sqlite/${safe}`;
  }
  return kind === "globals" ? `${engine}/users.sql` : `${engine}/${safe}.sql`;
}

/** An identifier in backticks. */
export function mysqlQuoteIdent(name: string): string {
  if (name.includes("\0")) {
    throw new Error("a NUL byte cannot be part of an identifier");
  }
  return `\`${name.replace(/`/g, "``")}\``;
}

/** A new schema's name (16 "D4" M3): 1 to 64 characters, nothing a server refuses. */
export function validMysqlSchemaName(name: string): boolean {
  const chars = [...name];
  return (
    chars.length > 0 &&
    chars.length <= 64 &&
    !/\s$/.test(name) &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
    !/[\u0000-\u001f\u007f]/.test(name) &&
    chars.every((char) => (char.codePointAt(0) ?? 0) <= 0xffff)
  );
}

/**
 * The errors of the client (`ERROR <n> (<state>) at line …`) that mean the restoring user lacks a
 * right: 1044 (schema), 1142 (table), 1227 (an administrative right such as setting a definer),
 * 1370 (routine) and 1419 (a routine or trigger while the binary log is on, without SUPER or
 * log_bin_trust_function_creators).
 */
const MYSQL_PERMISSION_ERRORS = new Set([1044, 1142, 1227, 1370, 1419]);

/** The run's error code for what the client wrote to stderr when it stopped. */
export function mysqlClientFailureCode(
  stderr: string,
): "db_permission_missing" | "db_restore_failed" {
  const match = /\bERROR (\d{4}) \(/.exec(stderr);
  return match && MYSQL_PERMISSION_ERRORS.has(Number(match[1]))
    ? "db_permission_missing"
    : "db_restore_failed";
}

/** `<name>_restored_<UTC time>`, cut to 64 characters. */
export function defaultMysqlRestoreName(name: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "_");
  const suffix = `_restored_${stamp}`;
  const base = [...name].slice(0, Math.max(0, 64 - suffix.length)).join("");
  return base + suffix;
}

// ---------------------------------------------------------------------------
// Which programs (16 "D4" M2)
// ---------------------------------------------------------------------------

export interface MysqlToolVersion {
  family: MysqlFamily;
  major: number;
  minor: number;
}

/**
 * The family and version in a program's `--version`: "mysqldump  Ver 8.4.3 for Linux …",
 * "mariadb-dump from 11.8.2-MariaDB, client 10.19 …", "mysqldump  Ver 10.19 Distrib
 * 10.11.6-MariaDB, for debian-linux-gnu …". Null when unknown.
 */
export function mysqlToolVersion(text: string): MysqlToolVersion | null {
  const maria =
    /from (\d+)\.(\d+)\.\d+-MariaDB/.exec(text) ?? /Distrib (\d+)\.(\d+)\.\d+-MariaDB/.exec(text);
  if (maria) {
    return { family: "mariadb", major: Number(maria[1]), minor: Number(maria[2]) };
  }
  if (/MariaDB/i.test(text)) {
    return null;
  }
  const mysql = /Ver (\d+)\.(\d+)\.\d+/.exec(text);
  if (mysql && Number(mysql[1]) >= 8) {
    return { family: "mysql", major: Number(mysql[1]), minor: Number(mysql[2]) };
  }
  return null;
}

/** The server's version from its greeting ("8.4.3", "5.5.5-10.11.6-MariaDB-…"). */
export function mysqlServerVersion(serverVersion: string): { major: number; minor: number } {
  const match = /^(?:5\.5\.5-)?(\d+)\.(\d+)/.exec(serverVersion);
  return { major: Number(match?.[1] ?? 0), minor: Number(match?.[2] ?? 0) };
}

export interface MysqlToolSet {
  family: MysqlFamily;
  version: { major: number; minor: number };
  dump: string;
  client: string;
}

export type MysqlToolChoice =
  | { ok: true; tools: MysqlToolSet }
  | {
      ok: false;
      code: "db_tool_missing" | "db_tool_too_old";
      message: string;
      found: string[];
    };

/** Where the worker's programs lie: Oracle's MySQL in /opt/mysql/bin, MariaDB's in /usr/bin. */
export const MYSQL_TOOL_DIRECTORIES = ["/opt/mysql/bin", "/usr/bin"] as const;

function runVersion(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      path,
      ["--version"],
      { timeout: 10_000, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/**
 * The programs for a server of `family` and `serverVersion` (16 "D4" M2): never across the
 * family; MySQL needs a client of 8.4 or newer and at least the server's version, MariaDB takes
 * the newest client found. Links are resolved; what runs is the resolved program.
 */
export async function chooseMysqlTools(
  family: MysqlFamily,
  serverVersion: { major: number; minor: number },
  dirs: readonly string[] = MYSQL_TOOL_DIRECTORIES,
): Promise<MysqlToolChoice> {
  const names =
    family === "mariadb"
      ? [
          ["mariadb-dump", "mariadb"],
          ["mysqldump", "mysql"],
        ]
      : [["mysqldump", "mysql"]];
  const found: (MysqlToolSet & { label: string })[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const [dumpName, clientName] of names) {
      const dumpPath = join(dir, dumpName as string);
      const clientPath = join(dir, clientName as string);
      if (!existsSync(dumpPath) || !existsSync(clientPath)) {
        continue;
      }
      let dump: string;
      let client: string;
      try {
        dump = realpathSync(dumpPath);
        client = realpathSync(clientPath);
      } catch {
        continue;
      }
      if (seen.has(dump)) {
        continue;
      }
      seen.add(dump);
      const version = mysqlToolVersion((await runVersion(dump)) ?? "");
      if (!version) {
        continue;
      }
      found.push({
        family: version.family,
        version: { major: version.major, minor: version.minor },
        // MariaDB's client is the one that matches its dump program; the link name may differ.
        dump: family === "mariadb" && dumpName === "mysqldump" ? dumpPath : dump,
        client: family === "mariadb" && clientName === "mysql" ? clientPath : client,
        label: `${version.family} ${version.major}.${version.minor}`,
      });
    }
  }
  const same = found
    .filter((tool) => tool.family === family)
    .sort((a, b) => b.version.major - a.version.major || b.version.minor - a.version.minor);
  const labels = found.map((tool) => tool.label);
  if (same.length === 0) {
    return {
      ok: false,
      code: "db_tool_missing",
      found: labels,
      message:
        family === "mysql"
          ? "mysqldump and mysql of MySQL 8.4 or newer were not found. A MariaDB client never dumps a MySQL server."
          : "mariadb-dump and mariadb were not found. A MySQL client never dumps a MariaDB server.",
    };
  }
  const newest = same[0] as MysqlToolSet & { label: string };
  const atLeast = (a: { major: number; minor: number }, b: { major: number; minor: number }) =>
    a.major > b.major || (a.major === b.major && a.minor >= b.minor);
  if (
    family === "mysql" &&
    (!atLeast(newest.version, { major: 8, minor: 4 }) || !atLeast(newest.version, serverVersion))
  ) {
    return {
      ok: false,
      code: "db_tool_too_old",
      found: labels,
      message: `mysqldump ${newest.version.major}.${newest.version.minor} found, the server runs MySQL ${serverVersion.major}.${serverVersion.minor}. Install the MySQL client 8.4 or newer, at least the server's version.`,
    };
  }
  const { label: _label, ...tools } = newest;
  return { ok: true, tools };
}

// ---------------------------------------------------------------------------
// The dump as text (16 "D4" M3, M4): counting and the DEFINER filter
// ---------------------------------------------------------------------------

/** The longest beginning of a line the scanner looks at; the rest of a long line passes. */
const HEAD_MAX = 64 * 1024;
/** How much of a line is enough to tell it is no DDL header (an `INSERT` passes at once). */
const DECIDE_BYTES = 16;

/** A quoted name: backticks, or double quotes as the dump programs write under ANSI_QUOTES. */
const QUOTED = '(?:`(?:[^`]|``)*`|"(?:[^"]|"")*")';
/** The routines' kinds, MariaDB's packages included (sql_mode ORACLE). */
const ROUTINE_KINDS = "PROCEDURE|FUNCTION|AGGREGATE FUNCTION|PACKAGE BODY|PACKAGE";
const DEFINER = `DEFINER=${QUOTED}(?:@${QUOTED})?`;
const ROUTINE = new RegExp(`^CREATE (?:${DEFINER} )?(${ROUTINE_KINDS}) `);
const ROUTINE_DEFINER = new RegExp(`^CREATE ${DEFINER} ((?:${ROUTINE_KINDS}) )`);
const TRIGGER = new RegExp(
  `^/\\*!50003 CREATE\\*/ (?:/\\*!50017 ${DEFINER}\\s?\\*/ )?/\\*!50003 TRIGGER `,
);
const TRIGGER_DEFINER = new RegExp(
  `^(/\\*!50003 CREATE\\*/ )/\\*!50017 ${DEFINER}\\s?\\*/ (/\\*!50003 TRIGGER )`,
);
const EVENT = new RegExp(
  `^/\\*!50106 CREATE\\*/ (?:/\\*!50117 ${DEFINER}\\s?\\*/ )?/\\*!50106 EVENT `,
);
const EVENT_DEFINER = new RegExp(
  `^(/\\*!50106 CREATE\\*/ )/\\*!50117 ${DEFINER}\\s?\\*/ (/\\*!50106 EVENT )`,
);
const VIEW_START = /^\/\*!50001 CREATE ALGORITHM=/;
const VIEW_DEFINER = new RegExp(`^/\\*!50013 ${DEFINER} SQL SECURITY (DEFINER|INVOKER) \\*/\\s*$`);
const VIEW_BODY = /^\/\*!50001 VIEW /;
const EVENT_NAME_AT = "/*!50106 EVENT ";

/** A character of an unquoted name or keyword (bytes over 0x7f read as latin1). */
const WORD_CHAR = /[A-Za-z0-9_$\u0080-\u00ff]/;

/** The end of the quoted word that starts at `start` (`…`, '…', "…"), or -1 when it is cut. */
function quotedEnd(line: string, start: number): number {
  const quote = line[start];
  let i = start + 1;
  while (i < line.length) {
    const c = line[i];
    if (c === "\\" && quote !== "`") {
      i += 2;
      continue;
    }
    if (c === quote) {
      if (line[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return -1;
}

/**
 * An event's header with its status set to `DISABLE` (16 "D4" M3): the words between the
 * event's name and `DO` are read outside quotes; every `ENABLE` there becomes `DISABLE`, and a
 * header without a status gets `DISABLE` before `DO` (the server's default is `ENABLE`). Null
 * when `DO` is not found on the line (cut off, or a quote that does not end on it): the header
 * cannot be checked.
 */
export function mysqlDisableEvent(line: string, from: number): string | null {
  const enables: number[] = [];
  let sawStatus = false;
  let i = from;
  while (i < line.length) {
    const c = line[i] as string;
    if (c === "`" || c === "'" || c === '"') {
      i = quotedEnd(line, i);
      if (i < 0) {
        return null;
      }
      continue;
    }
    if (WORD_CHAR.test(c)) {
      // A word as MySQL reads an unquoted name: it may begin with a digit (`1DO` is no DO).
      let j = i;
      while (j < line.length && WORD_CHAR.test(line[j] as string)) {
        j++;
      }
      if (j === line.length) {
        // The word may go on past what is here.
        return null;
      }
      const word = line.slice(i, j).toUpperCase();
      if (word === "DO") {
        let out = sawStatus ? line : `${line.slice(0, i)}DISABLE ${line.slice(i)}`;
        for (const at of enables.reverse()) {
          out = `${out.slice(0, at)}DISABLE${out.slice(at + "ENABLE".length)}`;
        }
        return out;
      }
      if (word === "ENABLE") {
        enables.push(i);
        sawStatus = true;
      } else if (word === "DISABLE") {
        sawStatus = true;
      }
      i = j;
      continue;
    }
    i++;
  }
  return null;
}

/** Could a line starting with `head` be one the scanner counts or rewrites? */
function candidate(head: string): boolean {
  return (
    head.startsWith("CREATE ") ||
    head.startsWith("/*!50001 ") ||
    head.startsWith("/*!50003 ") ||
    head.startsWith("/*!50013 ") ||
    head.startsWith("/*!50106 ") ||
    "CREATE ".startsWith(head) ||
    "/*!50".startsWith(head)
  );
}

/**
 * Reads a dump of mysqldump or mariadb-dump line by line, without holding a long line: only the
 * beginning of a line (up to 64 KiB) of a possible DDL header is looked at; an `INSERT` or any
 * other line passes as it comes. It knows where a statement starts (after a line that ends with
 * the delimiter, after `DELIMITER`, a comment or an empty line), so a line inside the body of a
 * routine never counts. It counts the objects (`TABLE`, `VIEW`, `PROCEDURE`, `FUNCTION`,
 * `TRIGGER`, `EVENT`), and with `stripDefiners` it removes the `DEFINER` clause from exactly the
 * header forms the dump programs write: never from data, never from anything else.
 */
export class MysqlDumpScanner {
  readonly counts: Record<string, number> = {};
  /** DEFINER clauses removed (restore). */
  definersRemoved = 0;
  /** Event headers set to `DISABLE` (restore). */
  eventsDisabled = 0;
  /**
   * Why a restore must stop: a header the filter has to rewrite could not be checked (longer
   * than it looks at, or not in the form the dump programs write). Nothing after it is handed on.
   */
  failure: string | null = null;
  private readonly strip: boolean;
  private head: Buffer[] = [];
  private headLength = 0;
  /** The rest of the current line passes without a look. */
  private passing = false;
  /** The last characters of a passing line that were not blank (for the delimiter). */
  private tail = "";
  private delimiter = ";";
  private atStart = true;
  /** Lines since a view's `CREATE ALGORITHM` began (0: none). */
  private viewLine = 0;

  constructor(options: { stripDefiners?: boolean } = {}) {
    this.strip = options.stripDefiners === true;
  }

  /** The bytes to hand on for `chunk` (the same ones, unless a definer was removed). */
  push(chunk: Buffer): Buffer {
    const out: Buffer[] = [];
    let offset = 0;
    while (offset < chunk.length && this.failure === null) {
      const newline = chunk.indexOf(0x0a, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      const piece = chunk.subarray(offset, end);
      offset = end;
      if (this.passing) {
        out.push(piece);
        this.noteTail(piece);
        if (newline >= 0) {
          this.passing = false;
          this.endLine(null);
        }
        continue;
      }
      // A line longer than HEAD_MAX is judged by its first HEAD_MAX + 1 bytes, however the
      // chunks fall; the rest of it passes.
      const content = newline >= 0 ? piece.length - 1 : piece.length;
      const room = HEAD_MAX + 1 - this.headLength;
      let rest: Buffer | null = null;
      if (content >= room) {
        this.head.push(piece.subarray(0, room));
        this.headLength += room;
        rest = piece.subarray(room);
      } else {
        this.head.push(piece);
        this.headLength += piece.length;
        if (newline >= 0) {
          out.push(this.finishLine());
          continue;
        }
      }
      const start = Buffer.concat(this.head);
      if (
        this.headLength > HEAD_MAX ||
        (this.headLength >= DECIDE_BYTES &&
          !candidate(start.subarray(0, DECIDE_BYTES).toString("latin1")))
      ) {
        // A long line, or one that cannot be a header: it passes as it comes. Its beginning
        // still counts (a routine header may be long). A restore rewrites a header within this
        // beginning, or stops when it cannot check it there.
        const prefix = start.toString("latin1");
        let handed: string | null = prefix;
        if (this.strip) {
          handed = this.lookPrefix(prefix);
        } else {
          this.look(prefix, false);
        }
        if (handed === null) {
          break;
        }
        out.push(Buffer.from(handed, "latin1"));
        this.head = [];
        this.headLength = 0;
        this.passing = true;
        this.tail = "";
        this.noteTail(start);
        if (rest !== null) {
          out.push(rest);
          this.noteTail(rest);
          if (newline >= 0) {
            this.passing = false;
            this.endLine(null);
          }
        }
      }
    }
    return out.length === 1 ? (out[0] as Buffer) : Buffer.concat(out);
  }

  /** The bytes still held at the end of the stream. */
  end(): Buffer {
    if (this.passing || this.head.length === 0 || this.failure !== null) {
      return Buffer.alloc(0);
    }
    return this.finishLine();
  }

  /**
   * The beginning of a line too long to hold (restore): a header form must be complete and
   * rewritten within it ({@link look} refuses any other), or the restore stops; any other line
   * passes as it is.
   */
  private lookPrefix(prefix: string): string | null {
    const rewritten = this.look(prefix, true);
    return this.failure === null ? rewritten : null;
  }

  private noteTail(piece: Buffer): void {
    const text = piece.toString("latin1").replace(/\s+$/, "");
    if (text.length > 0) {
      this.tail = (this.tail + text).slice(-8);
    }
  }

  /** A whole line in the head: count, maybe rewrite, hand on. */
  private finishLine(): Buffer {
    const line = Buffer.concat(this.head).toString("latin1");
    this.head = [];
    this.headLength = 0;
    const eol = /\r?\n$/.exec(line)?.[0] ?? "";
    const body = line.slice(0, line.length - eol.length);
    const rewritten = this.look(body, this.strip);
    if (this.failure !== null) {
      return Buffer.alloc(0);
    }
    this.endLine(body);
    return Buffer.from(rewritten + eol, "latin1");
  }

  /** Count `line` (without its end) and return it, rewritten when `rewrite` and a form matches. */
  private look(line: string, rewrite: boolean): string {
    if (this.viewLine > 0) {
      this.viewLine++;
      if (this.viewLine <= 3 && VIEW_DEFINER.test(line)) {
        if (!rewrite) {
          return line;
        }
        this.definersRemoved++;
        return line.replace(VIEW_DEFINER, (_match, security: string) => {
          return `/*!50013 SQL SECURITY ${security} */`;
        });
      }
      if (this.viewLine <= 3 && VIEW_BODY.test(line)) {
        this.bump("VIEW");
        this.viewLine = 0;
        return line;
      }
      if (rewrite && this.viewLine <= 3 && line.startsWith("/*!50013 ")) {
        return this.unchecked(line);
      }
      return line;
    }
    if (!this.atStart) {
      return line;
    }
    if (line.startsWith("CREATE TABLE ")) {
      this.bump("TABLE");
      return line;
    }
    if (line.startsWith("CREATE SEQUENCE ")) {
      this.bump("SEQUENCE");
      return line;
    }
    if (VIEW_START.test(line)) {
      this.viewLine = 1;
      return line;
    }
    const routine = ROUTINE.exec(line);
    if (routine) {
      this.bump((routine[1] as string).replace("AGGREGATE ", ""));
      if (rewrite && ROUTINE_DEFINER.test(line)) {
        this.definersRemoved++;
        return line.replace(ROUTINE_DEFINER, (_match, kind: string) => `CREATE ${kind}`);
      }
      return line;
    }
    if (TRIGGER.test(line)) {
      this.bump("TRIGGER");
      if (rewrite && TRIGGER_DEFINER.test(line)) {
        this.definersRemoved++;
        return line.replace(TRIGGER_DEFINER, (_match, a: string, b: string) => a + b);
      }
      return line;
    }
    if (EVENT.test(line)) {
      this.bump("EVENT");
      if (!rewrite) {
        return line;
      }
      let header = line;
      if (EVENT_DEFINER.test(line)) {
        this.definersRemoved++;
        header = line.replace(EVENT_DEFINER, (_match, a: string, b: string) => a + b);
      }
      // Never created enabled: a copy runs no job of the source, not even before the run
      // switches its events off at the end.
      const disabled = mysqlDisableEvent(
        header,
        header.indexOf(EVENT_NAME_AT) + EVENT_NAME_AT.length,
      );
      if (disabled === null) {
        this.failure = "an event header of the backup could not be checked";
        return line;
      }
      this.eventsDisabled++;
      return disabled;
    }
    // Fail closed: a statement that begins like a header but in no form the dump programs write
    // may carry a definer the filter cannot see.
    if (
      rewrite &&
      (line.startsWith("CREATE ") ||
        line.startsWith("/*!50003 CREATE*/") ||
        line.startsWith("/*!50106 CREATE*/") ||
        line.startsWith("/*!50013 "))
    ) {
      return this.unchecked(line);
    }
    return line;
  }

  private unchecked(line: string): string {
    this.failure = "a statement header of the backup is in no form Restow checks";
    return line;
  }

  /**
   * After a line (null: a passing line, judged by its tail): where the next statement starts.
   * `DELIMITER` changes the delimiter; an empty line or a comment changes nothing (inside the
   * body of a routine either may stand); any other line ends a statement when it ends with the
   * delimiter.
   */
  private endLine(body: string | null): void {
    const trimmed = body === null ? null : body.replace(/\s+$/, "");
    const tail = trimmed ?? this.tail;
    this.tail = "";
    if (trimmed !== null) {
      if (trimmed.startsWith("DELIMITER ")) {
        this.delimiter = trimmed.slice("DELIMITER ".length).trim() || ";";
        this.atStart = true;
        this.viewLine = 0;
        return;
      }
      if (trimmed === "" || trimmed.startsWith("--")) {
        return;
      }
    }
    this.atStart = tail.endsWith(this.delimiter);
    if (this.atStart) {
      this.viewLine = 0;
    }
  }

  private bump(kind: string): void {
    this.counts[kind] = (this.counts[kind] ?? 0) + 1;
  }
}

/** A stream that removes definers from a dump on its way to the client (restore only). */
export function mysqlDefinerFilter(): { stream: Transform; scanner: MysqlDumpScanner } {
  const scanner = new MysqlDumpScanner({ stripDefiners: true });
  const stream = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      const out = scanner.push(chunk);
      done(scanner.failure === null ? null : new Error(scanner.failure), out);
    },
    flush(done: TransformCallback) {
      const out = scanner.end();
      done(scanner.failure === null ? null : new Error(scanner.failure), out);
    },
  });
  return { stream, scanner };
}
