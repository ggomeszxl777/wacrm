/**
 * DB em memória que imita o subconjunto da API do Supabase usado pelo
 * SupabaseAuthStore (from/select/eq/in/maybeSingle/upsert/delete), com
 * suporte a isolamento por account_id e sem validação de FK (para testes).
 *
 * Permite testar o fluxo REAL de persistência (criptografia em repouso,
 * restauração, corrupção, isolamento) sem exigir Supabase remoto.
 */

export interface StoreRow {
  account_id: string
  type: string
  id: string
  value: string
  updated_at: string
}

type Filter = [string, unknown]

class QueryBuilder {
  private db: InMemoryDb
  private table: string
  private mode: 'select' | 'delete' | 'upsert' = 'select'
  private cols = '*'
  private filters: Filter[] = []
  private single = false
  private upsertRows: unknown[] | null = null

  constructor(db: InMemoryDb, table: string) {
    this.db = db
    this.table = table
  }

  select(cols = '*'): this {
    this.cols = cols
    return this
  }

  eq(col: string, val: unknown): this {
    this.filters.push([col, val])
    return this
  }

  in(col: string, vals: unknown[]): this {
    this.filters.push([col, vals])
    return this
  }

  maybeSingle(): this {
    this.single = true
    return this
  }

  upsert(rows: unknown[], _opts?: unknown): this {
    this.mode = 'upsert'
    this.upsertRows = rows
    return this
  }

  delete(): this {
    this.mode = 'delete'
    return this
  }

  then(
    resolve: (value: { data: unknown; error: null }) => unknown,
    reject?: (reason: unknown) => unknown,
  ): Promise<unknown> {
    try {
      if (this.mode === 'upsert') {
        for (const row of this.upsertRows as StoreRow[]) {
          const idx = this.db.rows.findIndex(
            (r) =>
              r.account_id === row.account_id &&
              r.type === row.type &&
              r.id === row.id,
          )
          if (idx >= 0) this.db.rows[idx] = { ...row, updated_at: new Date().toISOString() }
          else this.db.rows.push({ ...row, updated_at: new Date().toISOString() })
        }
        resolve({ data: null, error: null })
      } else if (this.mode === 'delete') {
        this.db.rows = this.db.rows.filter((r) => !this.matches(r))
        resolve({ data: null, error: null })
      } else {
        const rows = this.db.rows.filter((r) => this.matches(r))
        if (this.single) {
          resolve({ data: rows[0] ?? null, error: null })
        } else {
          const data = this.cols === 'id'
            ? rows.map((r) => ({ id: r.id }))
            : rows.map((r) => ({ value: r.value }))
          resolve({ data, error: null })
        }
      }
    } catch (e) {
      if (reject) reject(e)
      else throw e
    }
    return Promise.resolve({ data: null, error: null })
  }

  private matches(row: StoreRow): boolean {
    return this.filters.every(([col, val]) => {
      if (Array.isArray(val)) return (val as unknown[]).includes(row[col as keyof StoreRow])
      return row[col as keyof StoreRow] === val
    })
  }
}

/**
 * DB em memória com a interface mínima `from(table)` usada pelo store.
 * `rows` é exposto para inspeção/injeção direta (ex.: simular corrupção).
 */
export class InMemoryDb {
  rows: StoreRow[] = []

  from(_table: string): QueryBuilder {
    return new QueryBuilder(this, _table)
  }

  /** Injeta uma linha diretamente (para simular corrupção/tamper). */
  injectRaw(row: StoreRow): void {
    this.rows.push(row)
  }

  /** Retorna as linhas de uma account (para verificar isolamento/limpeza). */
  forAccount(accountId: string): StoreRow[] {
    return this.rows.filter((r) => r.account_id === accountId)
  }

  /** Conta linhas de uma account por type. */
  count(accountId: string, type?: string): number {
    return this.rows.filter(
      (r) => r.account_id === accountId && (type === undefined || r.type === type),
    ).length
  }
}
