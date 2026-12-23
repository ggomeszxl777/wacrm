import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { encrypt, decrypt, EncryptionError, DecryptionError } from './credentials.js'

const TEST_KEY = 'ab'.repeat(32) // 64 hex chars = 32 bytes (AES-256)
const OTHER_KEY = 'cd'.repeat(32)

describe('credentials — AES-256-GCM', () => {
  const originalKey = process.env.ENCRYPTION_KEY

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = TEST_KEY
  })

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = originalKey
  })

  it('roundtrip: encrypt -> decrypt preserves the plaintext', () => {
    const plain = 'creds-payload-123'
    const enc = encrypt(plain)
    expect(decrypt(enc)).toBe(plain)
  })

  it('roundtrip: JSON credentials survive encryption', () => {
    const creds = { registered: true, pushname: 'test', ident: 'abc' }
    const enc = encrypt(JSON.stringify(creds))
    expect(JSON.parse(decrypt(enc))).toEqual(creds)
  })

  it('ciphertext does not contain the plaintext (confidentiality at rest)', () => {
    const plain = 'SUPER-SECRET-CREDS-VALUE'
    const enc = encrypt(plain)
    expect(enc).not.toContain('SUPER-SECRET-CREDS-VALUE')
    // output is JSON with hex iv/ciphertext/tag
    const parsed = JSON.parse(enc) as { iv: string; ciphertext: string; tag: string }
    expect(parsed.ciphertext).not.toContain('SUPER-SECRET')
  })

  it('uses a fresh IV per encryption (same plaintext -> different ciphertext)', () => {
    const plain = 'same-plaintext'
    const e1 = encrypt(plain)
    const e2 = encrypt(plain)
    expect(e1).not.toBe(e2)
    expect(decrypt(e1)).toBe(plain)
    expect(decrypt(e2)).toBe(plain)
  })

  it('AES-GCM integrity: tampered ciphertext fails to decrypt', () => {
    const enc = encrypt('integrity-test-payload')
    const payload = JSON.parse(enc) as { iv: string; ciphertext: string; tag: string }
    // flip one hex char in ciphertext
    const flipped = (payload.ciphertext.length > 2 ? payload.ciphertext.slice(0, -2) : '00') +
      (payload.ciphertext.endsWith('00') ? '01' : '00')
    payload.ciphertext = flipped
    expect(() => decrypt(JSON.stringify(payload))).toThrow(DecryptionError)
  })

  it('AES-GCM integrity: tampered auth tag fails to decrypt', () => {
    const enc = encrypt('tamper-tag-test')
    const payload = JSON.parse(enc) as { iv: string; ciphertext: string; tag: string }
    payload.tag = payload.tag === '00'.repeat(16) ? '11'.repeat(16) : '00'.repeat(16)
    expect(() => decrypt(JSON.stringify(payload))).toThrow(DecryptionError)
  })

  it('AES-GCM integrity: tampered IV fails to decrypt', () => {
    const enc = encrypt('tamper-iv-test')
    const payload = JSON.parse(enc) as { iv: string; ciphertext: string; tag: string }
    payload.iv = payload.iv === '00'.repeat(12) ? '11'.repeat(12) : '00'.repeat(12)
    expect(() => decrypt(JSON.stringify(payload))).toThrow(DecryptionError)
  })

  it('wrong key fails to decrypt (DecryptionError)', () => {
    const enc = encrypt('key-mismatch-test')
    process.env.ENCRYPTION_KEY = OTHER_KEY
    expect(() => decrypt(enc)).toThrow(DecryptionError)
    process.env.ENCRYPTION_KEY = TEST_KEY
  })

  it('decrypt of non-JSON throws DecryptionError', () => {
    expect(() => decrypt('not-json')).toThrow(DecryptionError)
  })

  it('decrypt with wrong IV length throws DecryptionError', () => {
    const bad = JSON.stringify({ iv: '00', ciphertext: '00', tag: '00'.repeat(16) })
    expect(() => decrypt(bad)).toThrow(DecryptionError)
  })

  it('decrypt with wrong tag length throws DecryptionError', () => {
    const bad = JSON.stringify({ iv: '00'.repeat(12), ciphertext: '00', tag: '00' })
    expect(() => decrypt(bad)).toThrow(DecryptionError)
  })

  it('missing ENCRYPTION_KEY throws EncryptionError', () => {
    delete process.env.ENCRYPTION_KEY
    expect(() => encrypt('x')).toThrow(EncryptionError)
    expect(() => decrypt('x')).toThrow(EncryptionError)
  })

  it('invalid key hex (not 64 chars) throws EncryptionError', () => {
    process.env.ENCRYPTION_KEY = 'too-short'
    expect(() => encrypt('x')).toThrow(EncryptionError)
  })

  it('invalid key hex (odd non-hex) throws EncryptionError', () => {
    process.env.ENCRYPTION_KEY = 'z'.repeat(64)
    expect(() => encrypt('x')).toThrow(EncryptionError)
  })
})
