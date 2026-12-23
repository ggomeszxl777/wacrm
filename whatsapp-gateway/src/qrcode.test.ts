import { describe, it, expect } from 'vitest'
import { qrToDataURL } from './qrcode.js'

describe('qrToDataURL — QR Code Generation', () => {
  it('produces a valid PNG data URL for a given QR string', async () => {
    const qrString = 'ZZY4XYZTEST12345678901234567890'
    const dataUrl = await qrToDataURL(qrString)

    expect(dataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it('produces a non-empty base64 payload', async () => {
    const dataUrl = await qrToDataURL('test-qr-payload')
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
    expect(base64.length).toBeGreaterThan(0)
  })

  it('produces valid PNG magic bytes', async () => {
    const dataUrl = await qrToDataURL('png-magic-bytes-test')
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    const bytes = Buffer.from(base64, 'base64')
    expect(bytes.slice(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  })

  it('produces different data URLs for different QR strings', async () => {
    const url1 = await qrToDataURL('qr-abc')
    const url2 = await qrToDataURL('qr-def')
    expect(url1).not.toBe(url2)
  })

  it('produces stable output for the same input (idempotent)', async () => {
    const qrString = 'stable-qr-test-12345'
    const url1 = await qrToDataURL(qrString)
    const url2 = await qrToDataURL(qrString)
    expect(url1).toBe(url2)
  })
})
