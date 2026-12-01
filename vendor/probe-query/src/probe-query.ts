export type SqlValue = string | number | null | ArrayBuffer | ArrayBufferView;
export type ProbeParam = string | number | null;
export type ProbeCell = string | number | null | { readonly blobBytes: number };

export interface ProbeCursor {
  readonly columnNames: string[];
  readonly rowsWritten: number;
  raw(): IterableIterator<SqlValue[]>;
}

export interface ProbeStorage {
  readonly sql: { exec(query: string, ...bindings: unknown[]): ProbeCursor };
  transactionSync<T>(fn: () => T): T;
}

export interface ProbeLimits {
  readonly rows: number;
  readonly bytes: number;
  readonly statementChars: number;
  readonly params: number;
}

export const PROBE_LIMITS: ProbeLimits = { rows: 500, bytes: 1_000_000, statementChars: 10_000, params: 100 };

export interface ProbeRows {
  readonly columns: string[];
  readonly rows: ProbeCell[][];
  readonly truncated: boolean;
}

export interface ProbeColumn {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
}

export interface ProbeTable {
  readonly name: string;
  readonly sql: string;
  readonly rowCount?: number;
  readonly columns?: ProbeColumn[];
  readonly indexes?: { readonly name: string; readonly sql: string | null }[];
}

export type ProbeRefusalCode = "not_read_only" | "writes" | "hidden" | "too_long" | "bad_params" | "sql_error" | "no_such_table" | "no_such_object";

export interface ProbeHidden {
  readonly tables?: readonly string[];
  readonly columns?: Readonly<Record<string, readonly string[]>>;
  readonly keyPrefixes?: readonly string[];
}

const NOTHING_HIDDEN: ProbeHidden = {};

export type ProbeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: ProbeRefusalCode; readonly reason: string };

export interface ProbeQuery {
  readonly sql: string;
  readonly title: string;
}

export interface ProbeObjectKind {
  readonly kind: string;
  readonly naming: string;
  readonly about: string;
  readonly reads?: "sql" | "keys" | "both";
  readonly hidden?: ProbeHidden;
  readonly queries: readonly ProbeQuery[];
}

export interface ProbeTarget {
  readonly kind: string;
  readonly name: string;
}

export interface ProbeService {
  kinds(): Promise<readonly ProbeObjectKind[]>;
  query(target: ProbeTarget, sql: string, params: readonly ProbeParam[]): Promise<ProbeResult<ProbeRows>>;
  schema(target: ProbeTarget, table?: string): Promise<ProbeResult<ProbeTable[]>>;
  keys?(target: ProbeTarget, range: ProbeKeyRange): Promise<ProbeResult<ProbeRows>>;
}

const READ_ONLY_START = /^\s*(select|with|values|explain)\b/i;
const READ_ONLY_PRAGMA = /^\s*pragma\s+(table_info|table_xinfo|table_list|index_list|index_info|index_xinfo|foreign_key_list)\s*\(/i;
const INTERNAL_TABLES = ["_cf_", "sqlite_", "d1_"].map((prefix) => `name NOT LIKE '${prefix.replaceAll("_", "\\_")}%' ESCAPE '\\'`).join(" AND ");
const USER_TABLES = `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL AND ${INTERNAL_TABLES} ORDER BY name`;

class RolledBack {}

const refuse = (code: ProbeRefusalCode, reason: string) => ({ ok: false, code, reason }) as const;

const cellOf = (value: SqlValue): ProbeCell =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value) ? { blobBytes: value.byteLength } : value;

const cellBytes = (cell: ProbeCell) => (typeof cell === "string" ? cell.length * 3 : 8);

const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

const TCL_PARAMETER = /[:@$#][A-Za-z_]\w*\(/;

export const isOneStatement = (statement: string) => !TCL_PARAMETER.test(statement) && !/;\s*\S/.test(statement.replace(QUOTED_OR_COMMENT, " "));

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

function inRollback<T>(storage: ProbeStorage, read: () => T): T {
  let value: T | undefined;
  try {
    storage.transactionSync(() => {
      value = read();
      throw new RolledBack();
    });
  } catch (error) {
    if (!(error instanceof RolledBack)) throw error;
  }
  return value as T;
}

export function readOnlyQuery(
  storage: ProbeStorage,
  statement: string,
  params: readonly ProbeParam[] = [],
  limits: ProbeLimits = PROBE_LIMITS,
  hidden: ProbeHidden = NOTHING_HIDDEN,
): ProbeResult<ProbeRows> {
  const refused = checkedRead(statement, params, limits);
  if (refused) return refused;
  try {
    const read = inRollback(storage, () => {
      if (readsHidden(storage, statement, params, hidden)) return null;
      const cursor = storage.sql.exec(statement, ...params);
      const rows: ProbeCell[][] = [];
      let bytes = 0;
      let truncated = false;
      const each = cursor.raw();
      for (const raw of each) {
        const row = raw.map(cellOf);
        const size = row.reduce<number>((sum, cell) => sum + cellBytes(cell), 0);
        if (rows.length >= limits.rows || bytes + size > limits.bytes) {
          truncated = true;
          if (cursor.rowsWritten > 0) Array.from(each);
          break;
        }
        rows.push(row);
        bytes += size;
      }
      return { columns: [...cursor.columnNames], rows, truncated, written: cursor.rowsWritten };
    });
    if (read === null) return HIDDEN_TABLE(hidden);
    if (read.written > 0) return refuse("writes", "This statement writes. It was rolled back; the probe only reads.");
    return { ok: true, value: { columns: read.columns, rows: read.rows, truncated: read.truncated } };
  } catch (error) {
    return refuse("sql_error", error instanceof Error ? error.message : String(error));
  }
}

const CURSOR_OPENS = new Set(["OpenRead", "OpenWrite", "ReopenIdx"]);
const WHOLE_ROW_READS = new Set(["RowData", "RowCell"]);
const P2_IS_REGISTER = 0x10;

const hiddenNames = (hidden: ProbeHidden) => [
  ...(hidden.tables ?? []),
  ...Object.entries(hidden.columns ?? {}).map(([table, columns]) => `${table} (${columns.join(", ")})`),
];

const HIDDEN_TABLE = (hidden: ProbeHidden) =>
  refuse(
    "hidden",
    `This statement reads what the probe keeps hidden because it holds sign-in tokens or secrets: ${hiddenNames(hidden).join("; ")}. Name the other columns instead of *.`,
  );

interface HiddenLayout {
  readonly whole: Set<number>;
  readonly columnsByRoot: Map<number, Set<number>>;
}

const rowsOf = <T>(storage: ProbeStorage, query: string, ...bindings: unknown[]) => [...storage.sql.exec(query, ...bindings).raw()] as unknown as T[];

function hiddenLayout(storage: ProbeStorage, hidden: ProbeHidden): HiddenLayout {
  const whole = new Set<number>();
  const columnsByRoot = new Map<number, Set<number>>();
  const objectsOf = (table: string) =>
    rowsOf<[string, string, number, string | null]>(storage, "SELECT name, type, rootpage, sql FROM sqlite_master WHERE tbl_name = ? COLLATE NOCASE AND rootpage > 0", table);
  for (const table of hidden.tables ?? []) for (const [, , root] of objectsOf(table)) whole.add(Number(root));
  for (const [table, names] of Object.entries(hidden.columns ?? {})) {
    const objects = objectsOf(table);
    const info = rowsOf<[number, string, string, number, SqlValue, number, number]>(storage, `PRAGMA table_xinfo(${quoted(table)})`);
    const lower = new Set(names.map((name) => name.toLowerCase()));
    const hiddenCids = new Set(info.filter(([, name]) => lower.has(name.toLowerCase())).map(([cid]) => Number(cid)));
    const generated = info.some(([, , , , , , kind]) => Number(kind) !== 0);
    const keyHidden = info.some(([cid, , , , , pk]) => Number(pk) > 0 && hiddenCids.has(Number(cid)));
    const withoutRowid = objects.some(([, type, , sql]) => type === "table" && /without\s+rowid/i.test(sql ?? ""));
    for (const [name, type, root] of objects) {
      if (type === "table") {
        if (generated || withoutRowid || keyHidden) whole.add(Number(root));
        else columnsByRoot.set(Number(root), hiddenCids);
        continue;
      }
      const keyed = rowsOf<[number, number, string | null, number, string | null, number]>(storage, `PRAGMA index_xinfo(${quoted(name)})`);
      if (keyed.some(([, cid]) => Number(cid) === -2 || hiddenCids.has(Number(cid)))) whole.add(Number(root));
    }
  }
  return { whole, columnsByRoot };
}

function readsHidden(storage: ProbeStorage, statement: string, params: readonly ProbeParam[], hidden: ProbeHidden): boolean {
  if (hiddenNames(hidden).length === 0 || /^\s*explain\b/i.test(statement) || READ_ONLY_PRAGMA.test(statement)) return false;
  const { whole, columnsByRoot } = hiddenLayout(storage, hidden);
  const cursor = storage.sql.exec(`EXPLAIN ${withoutEnd(statement)}`, ...params);
  const at = (name: string) => cursor.columnNames.indexOf(name);
  const [opcodeAt, p1At, p2At, p5At] = [at("opcode"), at("p1"), at("p2"), at("p5")];
  const program = [...cursor.raw()];
  const [[virtualTables] = [0]] = rowsOf<[number]>(storage, "SELECT count(*) FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'");
  if (opcodeAt < 0 || p1At < 0 || p2At < 0 || p5At < 0 || !program.some((step) => step[opcodeAt] === "Init")) return true;
  const rootOfCursor = new Map<number, number>();
  for (const step of program) {
    const opcode = String(step[opcodeAt]);
    const p1 = Number(step[p1At]);
    const p2 = Number(step[p2At]);
    if (opcode === "VOpen" && Number(virtualTables) > 0) return true;
    if (CURSOR_OPENS.has(opcode)) {
      if ((Number(step[p5At]) & P2_IS_REGISTER) !== 0 || whole.has(p2)) return true;
      rootOfCursor.set(p1, p2);
    }
    if (opcode === "OpenDup" && rootOfCursor.has(p2)) rootOfCursor.set(p1, rootOfCursor.get(p2)!);
  }
  return program.some((step) => {
    const opcode = String(step[opcodeAt]);
    const root = rootOfCursor.get(Number(step[p1At]));
    const columns = root === undefined ? undefined : columnsByRoot.get(root);
    if (!columns) return false;
    return WHOLE_ROW_READS.has(opcode) || (opcode === "Column" && columns.has(Number(step[p2At])));
  });
}

export function tableSchema(storage: ProbeStorage, table?: string): ProbeResult<ProbeTable[]> {
  try {
    return inRollback(storage, () => {
      const tables = ([...storage.sql.exec(USER_TABLES).raw()] as [string, string][]).map(([name, sql]) => ({ name, sql }));
      if (table === undefined) return { ok: true, value: tables } as const;
      const found = tables.find((t) => t.name === table);
      if (!found) return refuse("no_such_table", `No table named ${table}. Call schema without a table to list them.`);
      const columns = ([...storage.sql.exec(`PRAGMA table_info(${quoted(found.name)})`).raw()] as [number, string, string, number, SqlValue, number][]).map(
        ([, name, type, notNull, , pk]) => ({ name, type, notNull: notNull === 1, primaryKey: pk > 0 }),
      );
      const indexes = (
        [...storage.sql.exec("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", found.name).raw()] as [string, string | null][]
      ).map(([name, sql]) => ({ name, sql }));
      const [[rowCount] = [0]] = [...storage.sql.exec(`SELECT count(*) FROM ${quoted(found.name)}`).raw()] as [number][];
      return { ok: true, value: [{ ...found, rowCount, columns, indexes }] } as const;
    });
  } catch (error) {
    return refuse("sql_error", error instanceof Error ? error.message : String(error));
  }
}

export interface ProbeKeyStorage {
  list(options?: { prefix?: string; start?: string; startAfter?: string; limit?: number }): Promise<Map<string, unknown>>;
}

export interface ProbeKeyRange {
  readonly prefix?: string;
  readonly start?: string;
}

const valueText = (value: unknown): ProbeCell => {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return { blobBytes: value.byteLength };
  if (typeof value === "string" || typeof value === "number" || value === null) return value;
  try {
    return JSON.stringify(value, (_key, inner: unknown) =>
      inner instanceof ArrayBuffer || ArrayBuffer.isView(inner) ? { blobBytes: inner.byteLength } : typeof inner === "bigint" ? String(inner) : inner,
    ) ?? String(value);
  } catch {
    return String(value);
  }
};

const KEY_PAGE = 20;

export async function readOnlyKeys(
  storage: ProbeKeyStorage,
  range: ProbeKeyRange = {},
  limits: ProbeLimits = PROBE_LIMITS,
  hidden: ProbeHidden = NOTHING_HIDDEN,
): Promise<ProbeResult<ProbeRows>> {
  const isHidden = (key: string) => (hidden.keyPrefixes ?? []).some((prefix) => key.startsWith(prefix));
  try {
    const rows: ProbeCell[][] = [];
    let bytes = 0;
    let after: string | undefined;
    for (;;) {
      const page = await storage.list({
        ...(range.prefix ? { prefix: range.prefix } : {}),
        ...(after === undefined ? (range.start ? { start: range.start } : {}) : { startAfter: after }),
        limit: KEY_PAGE,
      });
      for (const [key, value] of page) {
        after = key;
        if (isHidden(key)) continue;
        const row = [key, valueText(value)];
        const size = row.reduce<number>((sum, cell) => sum + cellBytes(cell), 0);
        if (rows.length >= limits.rows || bytes + size > limits.bytes) return { ok: true, value: { columns: ["key", "value"], rows, truncated: true } };
        rows.push(row);
        bytes += size;
      }
      if (page.size < KEY_PAGE) return { ok: true, value: { columns: ["key", "value"], rows, truncated: false } };
    }
  } catch (error) {
    return refuse("sql_error", error instanceof Error ? error.message : String(error));
  }
}

export interface ProbeD1Statement {
  bind(...values: unknown[]): ProbeD1Statement;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
}

export interface ProbeD1 {
  prepare(query: string): ProbeD1Statement;
}

const WRITING_OPCODES = new Set(["OpenWrite", "CreateBtree", "Destroy", "DropTable", "DropIndex", "DropTrigger", "ParseSchema", "VUpdate", "VCreate", "VDestroy", "Vacuum", "JournalMode", "SetCookie", "AutoCommit", "Savepoint"]);

const writesIn = (program: unknown[][], opcodeAt: number, p2At: number) =>
  opcodeAt < 0 ||
  p2At < 0 ||
  !program.some((step) => step[opcodeAt] === "Init" || step[opcodeAt] === "Halt") ||
  program.some((step) => {
    const opcode = String(step[opcodeAt]);
    return WRITING_OPCODES.has(opcode) || (opcode === "Transaction" && Number(step[p2At]) !== 0);
  });

const checkedRead = (statement: string, params: readonly ProbeParam[], limits: ProbeLimits) => {
  if (statement.length > limits.statementChars) return refuse("too_long", `A statement is at most ${limits.statementChars} characters.`);
  if (!READ_ONLY_START.test(statement) && !READ_ONLY_PRAGMA.test(statement)) {
    return refuse("not_read_only", "Only SELECT, WITH, VALUES, EXPLAIN and the schema PRAGMAs (table_info, index_list and their kin) run here.");
  }
  if (!isOneStatement(statement)) return refuse("not_read_only", "Send one statement at a time: nothing may follow its semicolon.");
  if (params.length > limits.params || params.some((p) => p !== null && typeof p !== "string" && typeof p !== "number")) {
    return refuse("bad_params", `Pass at most ${limits.params} parameters, each a string, a number or null.`);
  }
  return null;
};

const withoutEnd = (statement: string) => statement.replace(/;\s*(--[^\n]*\s*)*$/, "");

export async function readOnlyD1Query(db: ProbeD1, statement: string, params: readonly ProbeParam[] = [], limits: ProbeLimits = PROBE_LIMITS): Promise<ProbeResult<ProbeRows>> {
  const refused = checkedRead(statement, params, limits);
  if (refused) return refused;
  try {
    const bounded = READ_ONLY_START.test(statement) && !/^\s*explain\b/i.test(statement) ? `SELECT * FROM (${withoutEnd(statement)}\n) LIMIT ${limits.rows + 1}` : statement;
    if (!/^\s*explain\b/i.test(statement)) {
      const [names, ...program] = await db.prepare(`EXPLAIN ${withoutEnd(statement)}`).bind(...params).raw<unknown[]>({ columnNames: true });
      if (writesIn(program, names.indexOf("opcode"), names.indexOf("p2"))) return refuse("writes", "This statement writes. It did not run; the probe only reads.");
    }
    const [columns, ...found] = await db.prepare(bounded).bind(...params).raw<SqlValue[]>({ columnNames: true });
    const rows: ProbeCell[][] = [];
    let bytes = 0;
    let truncated = false;
    for (const raw of found) {
      const row = raw.map(cellOf);
      const size = row.reduce<number>((sum, cell) => sum + cellBytes(cell), 0);
      if (rows.length >= limits.rows || bytes + size > limits.bytes) {
        truncated = true;
        break;
      }
      rows.push(row);
      bytes += size;
    }
    return { ok: true, value: { columns: [...columns], rows, truncated } };
  } catch (error) {
    return refuse("sql_error", error instanceof Error ? error.message : String(error));
  }
}

export async function d1Schema(db: ProbeD1, table?: string): Promise<ProbeResult<ProbeTable[]>> {
  try {
    const [, ...listed] = await db.prepare(USER_TABLES).raw<[string, string]>({ columnNames: true });
    const tables = listed.map(([name, sql]) => ({ name, sql }));
    if (table === undefined) return { ok: true, value: tables };
    const found = tables.find((t) => t.name === table);
    if (!found) return refuse("no_such_table", `No table named ${table}. Call schema without a table to list them.`);
    const [, ...info] = await db.prepare(`PRAGMA table_info(${quoted(found.name)})`).raw<[number, string, string, number, SqlValue, number]>({ columnNames: true });
    const columns = info.map(([, name, type, notNull, , pk]) => ({ name, type, notNull: notNull === 1, primaryKey: pk > 0 }));
    const [, ...indexRows] = await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").bind(found.name).raw<[string, string | null]>({ columnNames: true });
    const [, [rowCount] = [0]] = await db.prepare(`SELECT count(*) FROM ${quoted(found.name)}`).raw<[number]>({ columnNames: true });
    return { ok: true, value: [{ ...found, rowCount, columns, indexes: indexRows.map(([name, sql]) => ({ name, sql })) }] };
  } catch (error) {
    return refuse("sql_error", error instanceof Error ? error.message : String(error));
  }
}

export type ProbeRead =
  | { readonly op: "query"; readonly sql: string; readonly params?: readonly ProbeParam[] }
  | { readonly op: "schema"; readonly table?: string }
  | { readonly op: "keys"; readonly range?: ProbeKeyRange };

export type ProbeAnswer = ProbeResult<ProbeRows> | ProbeResult<ProbeTable[]>;

export interface ProbeObjectStorage extends ProbeStorage, ProbeKeyStorage {}

const NOTHING_HERE = refuse("no_such_object", "That object holds nothing: no row and no key, so there is nothing to read.");

const holdsNoRows = (storage: ProbeStorage) =>
  ([...storage.sql.exec(USER_TABLES).raw()] as [string, string][]).every(([name]) => [...storage.sql.exec(`SELECT 1 FROM ${quoted(name)} LIMIT 1`).raw()].length === 0);

export async function probeRead(storage: ProbeObjectStorage, read: ProbeRead, hidden: ProbeHidden = NOTHING_HIDDEN): Promise<ProbeAnswer> {
  if (holdsNoRows(storage) && (await storage.list({ limit: 1 })).size === 0) return NOTHING_HERE;
  if (read.op === "keys") return readOnlyKeys(storage, read.range ?? {}, PROBE_LIMITS, hidden);
  return read.op === "query" ? readOnlyQuery(storage, read.sql, read.params ?? [], PROBE_LIMITS, hidden) : tableSchema(storage, read.table);
}

export const d1Read = (db: ProbeD1, read: ProbeRead): Promise<ProbeAnswer> =>
  read.op === "query"
    ? readOnlyD1Query(db, read.sql, read.params ?? [])
    : read.op === "schema"
      ? d1Schema(db, read.table)
      : Promise.resolve(refuse("no_such_object", "A D1 database keeps tables, not keys: use probe_query or probe_schema."));

export interface ProbeReader {
  read(read: ProbeRead): Promise<ProbeAnswer>;
}

export interface ProbeKindEntry {
  readonly about: ProbeObjectKind;
  open(name: string): Promise<ProbeReader | null>;
}

const NO_SUCH_KIND = (kind: string, kinds: readonly string[]) => refuse("no_such_object", `No kind named ${kind}. This service has: ${kinds.join(", ")}.`);
const NO_SUCH_NAME = (target: ProbeTarget) => refuse("no_such_object", `No ${target.kind} named ${target.name}.`);

export function probeService(entries: readonly ProbeKindEntry[]): ProbeService & { keys(target: ProbeTarget, range: ProbeKeyRange): Promise<ProbeResult<ProbeRows>> } {
  const byKind = new Map(entries.map((entry) => [entry.about.kind, entry]));
  const run = async (target: ProbeTarget, read: ProbeRead): Promise<ProbeAnswer> => {
    const entry = byKind.get(target.kind);
    if (!entry) return NO_SUCH_KIND(target.kind, [...byKind.keys()]);
    const reader = await entry.open(target.name);
    return reader ? reader.read(read) : NO_SUCH_NAME(target);
  };
  return {
    kinds: async () => entries.map((entry) => entry.about),
    query: (target, sql, params) => run(target, { op: "query", sql, params: [...(params ?? [])] }) as Promise<ProbeResult<ProbeRows>>,
    schema: (target, table) => run(target, { op: "schema", ...(table === undefined ? {} : { table }) }) as Promise<ProbeResult<ProbeTable[]>>,
    keys: (target, range) => run(target, { op: "keys", range }) as Promise<ProbeResult<ProbeRows>>,
  };
}

export const d1Reader = (db: ProbeD1): ProbeReader => ({ read: (read) => d1Read(db, read) });
