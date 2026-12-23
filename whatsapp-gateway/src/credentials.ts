import crypto from 'crypto'

const GCM_IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16
const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/

export class EncryptionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EncryptionError'
  }
}

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DecryptionError'
  }
}

function parseKeyHex(hex: string, label: string): Buffer {
  if (!KEY_HEX_PATTERN.test(hex)) {
    throw new EncryptionError(`${label} must be 64 hex characters (32 bytes)`)
  }
  return Buffer.from(hex, 'hex')
}

function activeKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY?.trim()
  if (!hex) {
    throw new EncryptionError('ENCRYPTION_KEY is required to encrypt gateway credentials')
  }
  return parseKeyHex(hex, 'ENCRYPTION_KEY')
}

export interface EncryptedPayload {
  iv: string
  ciphertext: string
  tag: string
}

/**
 * Criptografa um texto com AES-256-GCM usando a ENCRYPTION_KEY do projeto.
 * Mesmo algoritmo usado pelo CRM (src/lib/whatsapp/encryption.ts), para que
 * credenciais possam ser lidas por ambos os lados se necessário.
 */
export function encrypt(text: string): string {
  const key = activeKey()
  const iv = crypto.randomBytes(GCM_IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({ iv: iv.toString('hex'), ciphertext: ciphertext.toString('hex'), tag: tag.toString('hex') })
}

/**
 * Descriptografa um payload gerado por encrypt().
 */
export function decrypt(encrypted: string): string {
  const key = activeKey()
  let payload: EncryptedPayload
  try {
    payload = JSON.parse(encrypted) as EncryptedPayload
  } catch {
    throw new DecryptionError('Encrypted value is not valid JSON')
  }
  const iv = Buffer.from(payload.iv, 'hex')
  if (iv.length !== GCM_IV_LENGTH) {
    throw new DecryptionError(`Unexpected GCM IV length ${iv.length}`)
  }
  const authTag = Buffer.from(payload.tag, 'hex')
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new DecryptionError(`Unexpected GCM auth-tag length ${authTag.length}`)
  }
  const ciphertext = Buffer.from(payload.ciphertext, 'hex')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new DecryptionError('Decryption failed (wrong key or tampered data)')
  }
}
