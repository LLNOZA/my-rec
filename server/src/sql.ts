// node:sqlite の DatabaseSync と、Cloudflare Durable Objects の ctx.storage.sql の両方で使う最小の形。
// BotService と SyncStore はこの形だけに頼るので、同じコードが Node でも Cloudflare でも動く。
export type SqlValue = null | number | bigint | string | Uint8Array;

export interface SqlStmt {
  run(...params: SqlValue[]): { changes: number | bigint };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

export interface SqlDb {
  prepare(sql: string): SqlStmt;
  exec(sql: string): void;
}

/** Durable Object の SqlStorage（型は必要な分だけ）。 */
export interface DoSqlStorage {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[]; readonly rowsWritten: number };
}

/** ctx.storage.sql を SqlDb の形にする。 */
export class DoSqlDb implements SqlDb {
  private sql: DoSqlStorage;
  constructor(sql: DoSqlStorage) {
    this.sql = sql;
  }
  exec(s: string): void {
    this.sql.exec(s).toArray();
  }
  prepare(q: string): SqlStmt {
    const sql = this.sql;
    return {
      run(...p) {
        const c = sql.exec(q, ...p);
        c.toArray();
        return { changes: c.rowsWritten };
      },
      get(...p) {
        return sql.exec(q, ...p).toArray()[0];
      },
      all(...p) {
        return sql.exec(q, ...p).toArray();
      },
    };
  }
}
