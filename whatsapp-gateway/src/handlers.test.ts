import { describe, it, expect, vi } from 'vitest'
import { createRequestHandler, type GatewayLike } from './handlers.js'
import type { WASocket } from 'baileys'
import type { IncomingMessage, ServerResponse } from 'http'

function mockReq(
  method: string,
  url: string,
  headers: Record<string, string | string[] | undefined> = {},
  body = '',
): IncomingMessage {
  return {
    method,
    url,
    headers,
    on: vi.fn((event: string, cb: (chunk?: Buffer) => void) => {
      if (event === 'data' && body) cb(Buffer.from(body))
      if (event === 'end') cb()
    }),
  } as unknown as IncomingMessage
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: '',
    headersSent: false,
    writeHead: vi.fn((code: number, headers: Record<string, string>) => {
      res.statusCode = code
      res.headers = headers
      res.headersSent = true
    }),
    end: vi.fn((body?: string) => {
      res.body = body ?? ''
    }),
  }
  return res as unknown as ServerResponse & { statusCode: number; headers: Record<string, string>; body: string; headersSent: boolean }
}

const baseStatus: GatewayLike['getStatus'] = () => ({
  status: 'disconnected',
  phoneNumber: null,
  qrDataUrl: null,
  lastDisconnectCode: null,
  lastDisconnectReason: null,
})

function makeGateway(overrides: Partial<GatewayLike> = {}): GatewayLike {
  return {
    getStatus: baseStatus,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    getSocket: () => null,
    sendMessage: vi.fn(async () => ({
      ok: true,
      messageId: 'msg-sent-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      status: 'sent' as const,
    })),
    ...overrides,
  }
}

const AUTH_TOKEN = 'test-token'

describe('HTTP handlers — /qr endpoint (reading)', () => {
  it('returns 404 when no QR is available and status is not qr_ready', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq('GET', '/qr', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'QR code not available' })
  })

  it('returns 401 without auth token', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq('GET', '/qr', {})
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(401)
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' })
  })

  it('returns 200 with QR data URL when status is qr_ready', async () => {
    const gateway = makeGateway({
      getStatus: () => ({
        status: 'qr_ready',
        phoneNumber: null,
        qrDataUrl: 'data:image/png;base64,QUJDREVGR0g=',
        lastDisconnectCode: null,
        lastDisconnectReason: null,
      }),
    })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('GET', '/qr', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.qrDataUrl).toBe('data:image/png;base64,QUJDREVGR0g=')
    expect(body.status).toBe('qr_ready')
  })

  it('returns 200 with QR when status is connected but qrDataUrl present', async () => {
    // Edge: endpoint returns QR if qrDataUrl exists even when not qr_ready
    const gateway = makeGateway({
      getStatus: () => ({
        status: 'connected',
        phoneNumber: '5511999999999@s.whatsapp.net',
        qrDataUrl: 'data:image/png;base64,ABC123',
        lastDisconnectCode: null,
        lastDisconnectReason: null,
      }),
    })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('GET', '/qr', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).qrDataUrl).toBe('data:image/png;base64,ABC123')
  })

  it('accepts Bearer token case-insensitively', async () => {
    const gateway = makeGateway({
      getStatus: () => ({
        status: 'qr_ready',
        phoneNumber: null,
        qrDataUrl: 'data:image/png;base64,XYZ',
        lastDisconnectCode: null,
        lastDisconnectReason: null,
      }),
    })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('GET', '/qr', { authorization: 'bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(200)
  })

  it('health endpoint returns ok without auth', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq('GET', '/health', {})
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true })
  })

  it('returns 404 for unknown route', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq('GET', '/unknown', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(404)
  })

  it('POST /connect calls gateway.connect and returns status', async () => {
    const connect = vi.fn(async () => {})
    const gateway = makeGateway({ connect })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('POST', '/connect', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(connect).toHaveBeenCalled()
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).ok).toBe(true)
  })

  it('POST /disconnect calls gateway.disconnect', async () => {
    const disconnect = vi.fn(async () => {})
    const gateway = makeGateway({ disconnect })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('POST', '/disconnect', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(disconnect).toHaveBeenCalled()
    expect(res.statusCode).toBe(200)
  })

  it('POST /logout calls gateway.logout', async () => {
    const logout = vi.fn(async () => {})
    const gateway = makeGateway({ logout })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('POST', '/logout', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(logout).toHaveBeenCalled()
    expect(res.statusCode).toBe(200)
  })

  it('POST /restart calls gateway.restart', async () => {
    const restart = vi.fn(async () => {})
    const gateway = makeGateway({ restart })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq('POST', '/restart', { authorization: 'Bearer test-token' })
    const res = mockRes()
    await handler(req, res)

    expect(restart).toHaveBeenCalled()
    expect(res.statusCode).toBe(200)
  })

  it('POST /send envia mensagem via gateway.sendMessage', async () => {
    const sendMessage = vi.fn(async () => ({
      ok: true,
      messageId: 'baileys-123',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      status: 'sent' as const,
    }))
    const gateway = makeGateway({ sendMessage })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq(
      'POST',
      '/send',
      { authorization: 'Bearer test-token' },
      JSON.stringify({ to: '+5511999999999', text: 'hello' }),
    )
    const res = mockRes()
    await handler(req, res)

    expect(sendMessage).toHaveBeenCalledWith('+5511999999999', 'hello')
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      messageId: 'baileys-123',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      status: 'sent',
    })
  })

  it('POST /send retorna 502 quando gateway.sendMessage falha', async () => {
    const sendMessage = vi.fn(async () => ({
      ok: false,
      messageId: null,
      conversationId: null,
      contactId: null,
      status: 'failed' as const,
      error: 'Sessão não conectada',
    }))
    const gateway = makeGateway({ sendMessage })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq(
      'POST',
      '/send',
      { authorization: 'Bearer test-token' },
      JSON.stringify({ to: '+5511999999999', text: 'hi' }),
    )
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(502)
    expect(JSON.parse(res.body)).toEqual({
      ok: false,
      messageId: null,
      conversationId: null,
      contactId: null,
      status: 'failed',
      error: 'Sessão não conectada',
    })
  })

  it('POST /send retorna 400 para JSON inválido', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq('POST', '/send', { authorization: 'Bearer test-token' }, '{invalid json')
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: 'Invalid JSON body' })
  })

  it('POST /send retorna 400 para to ou text ausentes', async () => {
    const handler = createRequestHandler(makeGateway(), AUTH_TOKEN)
    const req = mockReq(
      'POST',
      '/send',
      { authorization: 'Bearer test-token' },
      JSON.stringify({ to: '+5511999999999' }),
    )
    const res = mockRes()
    await handler(req, res)

    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: 'Missing "to" or "text"' })
  })

  it('POST /send não aceita account_id do cliente (usa gateway interno)', async () => {
    const sendMessage = vi.fn(async () => ({
      ok: true,
      messageId: 'baileys-123',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      status: 'sent' as const,
    }))
    const gateway = makeGateway({ sendMessage })
    const handler = createRequestHandler(gateway, AUTH_TOKEN)
    const req = mockReq(
      'POST',
      '/send',
      { authorization: 'Bearer test-token' },
      JSON.stringify({
        to: '+5511999999999',
        text: 'hello',
        account_id: 'other-account',
      }),
    )
    const res = mockRes()
    await handler(req, res)

    // sendMessage é chamado apenas com to e text; account_id do cliente é ignorado
    expect(sendMessage).toHaveBeenCalledWith('+5511999999999', 'hello')
    expect(sendMessage).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'other-account',
    )
    expect(res.statusCode).toBe(200)
  })
})
