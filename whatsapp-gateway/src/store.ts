import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from 'baileys'
import { decrypt, encrypt, DecryptionError } from './credentials.js'
import { log } from './logger.js'

/**
 * Interface mínima do banco para o auth store do Baileys.
 * Contrato em TEXTO PLAIN: `read` devolve o valor descriptografado e
 * `write` recebe valores em texto claro que são criptografados em repouso.
 * Implementada sobre Supabase (service role, pois ignora RLS — o gateway
 * valida a autorização e limita operações à account configurada).
 */
interface Db {
  read(type: string, id: string): Promise<string | undefined>
  write(rows: { type: string; id: string; value: string | null }[]): Promise<void>
  ids(type: string): Promise<string[]>
}

/**
 * Auth store do Baileys com persistência em Supabase e criptografia em repouso.
 *
 * Regras de segurança:
 * - Todas as operações são scoped por GATEWAY_ACCOUNT_ID.
 * - Valores (creds + SignalKeyStore) são criptografados com AES-256-GCM
 *   usando ENCRYPTION_KEY antes de gravar e descriptografados ao ler.
 * - O GCM fornece integridade: qualquer adulteração/truncamento falha na
 *   descriptografia (DecryptionError), detectando corrupção.
 * - creds e keys são gravados de forma incremental (só o que mudou).
 */
export class SupabaseAuthStore implements Db {
  private db: any
  private accountId: string

  constructor(db: any, accountId: string) {
    this.db = db
    this.accountId = accountId
  }

  async read(type: string, id: string): Promise<string | undefined> {
    const { data, error } = await this.db
      .from('whatsapp_session_store')
      .select('value')
      .eq('account_id', this.accountId)
      .eq('type', type)
      .eq('id', id)
      .maybeSingle()
    if (error) throw error
    const raw = (data as { value?: string } | null)?.value
    if (raw === null || raw === undefined) return undefined
    // Descriptografia em repouso: lança DecryptionError se adulterado/corrupto.
    return decrypt(raw)
  }

  async write(rows: { type: string; id: string; value: string | null }[]): Promise<void> {
    if (rows.length === 0) return

    const upsertRows = rows
      .filter((r) => r.value !== null)
      .map((r) => ({
        account_id: this.accountId,
        type: r.type,
        id: r.id,
        value: encrypt(r.value as string), // criptografia em repouso
        updated_at: new Date().toISOString(),
      }))

    const deleteRows = rows.filter((r) => r.value === null)

    if (upsertRows.length > 0) {
      const { error } = await this.db.from('whatsapp_session_store').upsert(upsertRows, {
        onConflict: ['account_id', 'type', 'id'],
      })
      if (error) throw error
    }

    if (deleteRows.length > 0) {
      // Delete each (type, id) pair individually to avoid a Cartesian
      // product: .in('type', [...types]).in('id', [...ids]) would delete
      // every combination, potentially removing keys that should survive.
      for (const { type, id } of deleteRows) {
        const { error } = await this.db
          .from('whatsapp_session_store')
          .delete()
          .eq('account_id', this.accountId)
          .eq('type', type)
          .eq('id', id)
        if (error) throw error
      }
    }
  }

  async ids(type: string): Promise<string[]> {
    const { data, error } = await this.db
      .from('whatsapp_session_store')
      .select('id')
      .eq('account_id', this.accountId)
      .eq('type', type)
    if (error) throw error
    return (data as Array<{ id: string }> ?? []).map((row) => row.id)
  }

  /** Apaga TODAS as credenciais/keys da account (usado em logout/corrução). */
  async clearAll(): Promise<void> {
    const { error } = await this.db
      .from('whatsapp_session_store')
      .delete()
      .eq('account_id', this.accountId)
    if (error) throw error
  }
}

export interface AuthStateWithMeta {
  state: AuthenticationState
  saveCreds: () => Promise<void>
  /** true se creds válidas foram restauradas do store (sem necessidade de QR). */
  restoredCreds: boolean
  /** true se existia creds corrompido/adulterado (foi limpo; re-pair necessário). */
  credsCorrupted: boolean
}

/**
 * Cria o AuthenticationState do Baileys com persistência criptografada em Supabase.
 *
 * - Lê creds do store; se presentes e íntegros, restaura (sem QR).
 * - Se creds corrompido/adulterado (falha AES-GCM/JSON), limpa o store e
 *   sinaliza credsCorrupted (re-pair limpo necessário).
 * - keys são lidas incrementalmente; uma key corrompida é ignorada com warning.
 */
export async function createSupabaseAuthState(
  db: any,
  accountId: string,
): Promise<AuthStateWithMeta> {
  const store = new SupabaseAuthStore(db, accountId)

  let creds: AuthenticationCreds
  let restoredCreds = false
  let credsCorrupted = false

  const saved = await store.read('creds', 'creds').catch((err: unknown) => {
    if (err instanceof DecryptionError) {
      credsCorrupted = true
      return undefined
    }
    throw err
  })

  if (saved !== undefined) {
    try {
      creds = JSON.parse(saved, BufferJSON.reviver) as AuthenticationCreds
      restoredCreds = true
    } catch {
      credsCorrupted = true
      creds = initAuthCreds()
    }
  } else {
    creds = initAuthCreds()
  }

  // Creds corrompido: limpa tudo (creds + keys) para re-pair limpo e sem
  // keys órfãs/incompatíveis. Dados corrompidos não são "válidos a perder".
  if (credsCorrupted) {
    log('error', 'Corrupted credentials detected; clearing store for clean re-pair')
    await store.clearAll()
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      async get(type, ids) {
        const found: { [id: string]: SignalDataTypeMap[typeof type] } = {}
        await Promise.all(
          ids.map(async (id) => {
            let raw: string | undefined
            try {
              raw = await store.read(type, id)
            } catch (err) {
              if (err instanceof DecryptionError) {
                log('warn', `Skipping corrupt key ${type}/${id}`, err)
                return
              }
              throw err
            }
            if (!raw) return
            let value: unknown = JSON.parse(raw, BufferJSON.reviver)
            if (type === 'app-state-sync-key') {
              value = proto.Message.AppStateSyncKeyData.fromObject(
                value as Parameters<typeof proto.Message.AppStateSyncKeyData.fromObject>[0],
              )
            }
            found[id] = value as SignalDataTypeMap[typeof type]
          })
        )
        return found
      },
      async set(data: SignalDataSet) {
        const rows: { type: string; id: string; value: string | null }[] = []
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries ?? {})) {
            rows.push({
              type,
              id,
              value: value ? JSON.stringify(value, BufferJSON.replacer) : null,
            })
          }
        }
        await store.write(rows)
      },
      async *listIds(type: keyof SignalDataTypeMap) {
        yield* await store.ids(type)
      },
    },
  }

  const saveCreds = async () => {
    await store.write([
      {
        type: 'creds',
        id: 'creds',
        value: JSON.stringify(creds, BufferJSON.replacer),
      },
    ])
  }

  return { state, saveCreds, restoredCreds, credsCorrupted }
}
