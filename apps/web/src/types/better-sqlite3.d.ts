declare module "better-sqlite3" {
  namespace Database {
    interface RunResult {
      changes: number;
      lastInsertRowid: number | bigint;
    }

    interface Statement {
      pluck(toggle?: boolean): this;
      run(...params: unknown[]): RunResult;
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
    }

    interface Database {
      prepare(source: string): Statement;
      transaction<T extends (...args: never[]) => unknown>(
        fn: T,
      ): T & { immediate: T; deferred: T; exclusive: T };
      exec(source: string): this;
      pragma(source: string): unknown;
      close(): void;
    }
  }

  class Database implements Database.Database {
    constructor(filename: string, options?: { fileMustExist?: boolean });
    prepare(source: string): Database.Statement;
    transaction<T extends (...args: never[]) => unknown>(
      fn: T,
    ): T & { immediate: T; deferred: T; exclusive: T };
    exec(source: string): this;
    pragma(source: string): unknown;
    close(): void;
  }

  export = Database;
}
