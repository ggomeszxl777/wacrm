import { describe, it, expect, beforeEach } from 'vitest'
import { BufferJSON } from 'baileys'
import { SupabaseAuthStore, createSupabaseAuthState } from './store.js'
import { decrypt } from './credentials.js'
import { InMemoryDb } from './__tests__/inMemoryDb.js'

const ACCOUNT = 'account-a'
const OTHER = 'account-b'

describe('SupabaseAuthStore — persistence encrypted at rest', () => {
  let db: InMemoryDb
  let store: SupabaseAuthStore

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32)
    db = new InMemoryDb()
    store = new SupabaseAuthStore(db, ACCOUNT)
  })

  it('roundtrip: creds and keys survive write/read (decrypted on read)', async () => {
    const creds = { registered: true, pushname: 'test', ident: 'xyz' }
    await store.write([
      { type: 'creds', id: 'creds', value: JSON.stringify(creds, BufferJSON.replacer) },
      { type: 'session', id: 'key1', value: JSON.stringify({ data: 'v1' }) },
    ])

    const readCreds = await store.read('creds', 'creds')
    expect(JSON.parse(readCreds as string, BufferJSON.reviver)).toEqual(creds)
    const readKey = await store.read('session', 'key1')
    expect(JSON.parse(readKey as string, BufferJSON.reviver)).toEqual({ data: 'v1' })
  })

  it('stores ciphertext at rest (plaintext not present in DB)', async () => {
    const secret = 'MY-SECRET-KEY-DATA'
    await store.write([
      { type: 'session', id: 'k', value: JSON.stringify({ data: secret }) },
    ])
    const raw = db.forAccount(ACCOUNT)[0].value
    // raw is encrypted JSON, not the plaintext JSON
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain('MY-SECRET')
    // and it decrypts back to the plaintext
    expect(decrypt(raw)).toContain(secret)
  })

  it('isolates data by account_id (no cross-account leakage)', async () => {
    const storeB = new SupabaseAuthStore(db, OTHER)
    await store.write([
      { type: 'creds', id: 'creds', value: JSON.stringify({ who: 'A' }) },
    ])
    expect(await storeB.read('creds', 'creds')).toBeUndefined()
    expect(await store.read('creds', 'creds')).toBeDefined()
  })

  it('writes incrementally (only changed keys) and accumulates keys', async () => {
    await store.write([
      { type: 'session', id: 'k1', value: JSON.stringify({ data: 'v1' }) },
    ])
    await store.write([
      { type: 'session', id: 'k2', value: JSON.stringify({ data: 'v2' }) },
    ])
    expect((await store.ids('session')).sort()).toEqual(['k1', 'k2'])
  })

  it('deletes rows when value is null', async () => {
    await store.write([
      { type: 'creds', id: 'creds', value: '{}' },
      { type: 'session', id: 'k', value: '{}' },
    ])
    expect(db.count(ACCOUNT)).toBe(2)
    await store.write([{ type: 'creds', id: 'creds', value: null }])
    expect(db.count(ACCOUNT, 'creds')).toBe(0)
    expect(db.count(ACCOUNT, 'session')).toBe(1)
  })

  it('clearAll removes all creds and keys for the account', async () => {
    await store.write([
      { type: 'creds', id: 'creds', value: '{}' },
      { type: 'session', id: 'k1', value: '{}' },
      { type: 'session', id: 'k2', value: '{}' },
    ])
    expect(db.count(ACCOUNT)).toBe(3)
    await store.clearAll()
    expect(db.count(ACCOUNT)).toBe(0)
    // other account untouched
  })

  it('returns undefined for missing keys', async () => {
    expect(await store.read('creds', 'creds')).toBeUndefined()
    expect(await store.ids('session')).toEqual([])
  })
})

describe('createSupabaseAuthState — restore / corruption / isolation', () => {
  let db: InMemoryDb

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = 'ab'.repeat(32)
    db = new InMemoryDb()
  })

  it('restores creds and keys on re-init (simulates restart) without new QR', async () => {
    // first "session": save creds + keys
    const first = await createSupabaseAuthState(db, ACCOUNT)
    expect(first.restoredCreds).toBe(false)
    await first.state.keys.set({ session: { k1: { data: 'v1' }, k2: { data: 'v2' } } } as never)
    await first.saveCreds()

    // "restart": new auth state reads from store
    const second = await createSupabaseAuthState(db, ACCOUNT)
    expect(second.restoredCreds).toBe(true)
    expect(second.credsCorrupted).toBe(false)
    expect(second.state.creds).toEqual(first.state.creds)

    const got = await second.state.keys.get('session', ['k1', 'k2'])
    expect(got.k1).toEqual({ data: 'v1' })
    expect(got.k2).toEqual({ data: 'v2' })
  })

  it('fresh start when no credentials exist', async () => {
    const { restoredCreds, credsCorrupted, state } = await createSupabaseAuthState(db, ACCOUNT)
    expect(restoredCreds).toBe(false)
    expect(credsCorrupted).toBe(false)
    expect(state.creds).toBeDefined()
  })

  it('detects corrupted creds, clears store, and signals re-pair', async () => {
    const s = new SupabaseAuthStore(db, ACCOUNT)
    await s.write([
      { type: 'creds', id: 'creds', value: JSON.stringify({ registered: true }) },
      { type: 'session', id: 'k1', value: JSON.stringify({ data: 'v' }) },
    ])
    expect(db.count(ACCOUNT)).toBe(2)
    // tamper creds blob so AES-GCM/JSON decryption fails
    db.rows = db.rows.map((r) =>
      r.type === 'creds' && r.id === 'creds' ? { ...r, value: 'corrupted-blob' } : r,
    )

    const { restoredCreds, credsCorrupted, state } = await createSupabaseAuthState(db, ACCOUNT)
    expect(credsCorrupted).toBe(true)
    expect(restoredCreds).toBe(false)
    expect(db.count(ACCOUNT)).toBe(0) // cleaned for clean re-pair
    expect(state.creds).toBeDefined() // fresh creds
  })

  it('skips a corrupt key but restores valid keys', async () => {
    const first = await createSupabaseAuthState(db, ACCOUNT)
    await first.state.keys.set({ session: { good: { data: 'g' }, bad: { data: 'b' } } } as never)
    await first.saveCreds()
    // tamper only the 'bad' key
    db.rows = db.rows.map((r) =>
      r.type === 'session' && r.id === 'bad' ? { ...r, value: 'corrupt!!' } : r,
    )

    const second = await createSupabaseAuthState(db, ACCOUNT)
    expect(second.restoredCreds).toBe(true) // creds still fine
    const got = await second.state.keys.get('session', ['good', 'bad'])
    expect(got.good).toEqual({ data: 'g' })
    expect(got.bad).toBeUndefined() // corrupt key skipped
  })

  it('isolates restored sessions by account_id', async () => {
    const a = await createSupabaseAuthState(db, ACCOUNT)
    await a.saveCreds()
    const b = await createSupabaseAuthState(db, OTHER)
    expect(b.restoredCreds).toBe(false) // different account -> fresh, not A's creds
  })
})
