import type { IncomingMessage, ServerResponse } from 'http'
import type { WASocket } from 'baileys'
import { log } from './logger.js'

/**
 * Contrato mínimo do gateway usado pelos handlers HTTP.
 * Permite testar os endpoints com um mock, sem a dependência do socket Baileys.
 */
export interface GatewayLike {
  getStatus(): {
    status: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'logged_out'
    phoneNumber: string | null
    qrDataUrl: string | null
    lastDisconnectCode: number | null
    lastDisconnectReason: string | null
  }
  connect(): Promise<void>
  disconnect(): Promise<void>
  logout(): Promise<void>
  restart(): Promise<void>
  getSocket(): WASocket | null
  sendMessage(
    to: string,
    text: string,
  ): Promise<{
    ok: boolean
    messageId: string | null
    conversationId: string | null
    contactId: string | null
    status: 'sent' | 'failed' | 'sending'
    error?: string
  }>
}

export function jsonResponse(
  data: unknown,
  statusCode = 200,
): { statusCode: number; body: string; headers: Record<string, string> } {
  return {
    statusCode,
    body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json' },
  }
}

export function errorResponse(message: string, statusCode = 500) {
  return jsonResponse({ error: message }, statusCode)
}

export function authMiddleware(headers: Record<string, string | string[] | undefined>, authToken: string): boolean {
  const auth = headers['authorization']
  const token = Array.isArray(auth) ? auth[0] : auth
  if (!token) return false
  return token.replace(/^Bearer\s+/i, '').trim() === authToken
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

/**
 * Cria o handler HTTP para os endpoints do gateway.
 * Usado por index.ts (servidor real) e por testes (handler isolado).
 */
export function createRequestHandler(
  gateway: GatewayLike,
  authToken: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = req.method ?? 'GET'

    // Health check sem autenticação
    if (path === '/health' && method === 'GET') {
      const { statusCode, body, headers } = jsonResponse({ ok: true })
      res.writeHead(statusCode, headers)
      res.end(body)
      return
    }

    // Autenticação para todos os outros endpoints
    if (!authMiddleware(req.headers as Record<string, string | string[] | undefined>, authToken)) {
      const { statusCode, body, headers } = errorResponse('Unauthorized', 401)
      res.writeHead(statusCode, headers)
      res.end(body)
      return
    }

    try {
      // GET /status
      if (path === '/status' && method === 'GET') {
        const { statusCode, body, headers } = jsonResponse(gateway.getStatus())
        res.writeHead(statusCode, headers)
        res.end(body)
        return
      }

      // GET /qr — QR Code como Data URL (base64 PNG)
      if (path === '/qr' && method === 'GET') {
        const status = gateway.getStatus()
        if (!status.qrDataUrl && status.status !== 'qr_ready') {
          const { statusCode, body, headers } = errorResponse('QR code not available', 404)
          res.writeHead(statusCode, headers)
          res.end(body)
          return
        }
        const { statusCode, body, headers } = jsonResponse({
          qrDataUrl: status.qrDataUrl,
          status: status.status,
        })
        res.writeHead(statusCode, headers)
        res.end(body)
        return
      }

      // POST /connect
      if (path === '/connect' && method === 'POST') {
        try {
          await gateway.connect()
          const { statusCode, body, headers } = jsonResponse({ ok: true, status: gateway.getStatus().status })
          res.writeHead(statusCode, headers)
          res.end(body)
        } catch (error: any) {
          const { statusCode, body, headers } = errorResponse(error?.message ?? 'Connect failed', 500)
          res.writeHead(statusCode, headers)
          res.end(body)
        }
        return
      }

      // POST /disconnect
      if (path === '/disconnect' && method === 'POST') {
        await gateway.disconnect()
        const { statusCode, body, headers } = jsonResponse({ ok: true })
        res.writeHead(statusCode, headers)
        res.end(body)
        return
      }

      // POST /logout
      if (path === '/logout' && method === 'POST') {
        await gateway.logout()
        const { statusCode, body, headers } = jsonResponse({ ok: true })
        res.writeHead(statusCode, headers)
        res.end(body)
        return
      }

      // POST /restart
      if (path === '/restart' && method === 'POST') {
        try {
          await gateway.restart()
          const { statusCode, body, headers } = jsonResponse({ ok: true })
          res.writeHead(statusCode, headers)
          res.end(body)
        } catch (error: any) {
          const { statusCode, body, headers } = errorResponse(error?.message ?? 'Restart failed', 500)
          res.writeHead(statusCode, headers)
          res.end(body)
        }
        return
      }

      // POST /send
      if (path === '/send' && method === 'POST') {
        const body = await readBody(req)
        let payload: { to?: string; text?: string }
        try {
          payload = JSON.parse(body)
        } catch {
          const { statusCode, body: errBody, headers } = errorResponse('Invalid JSON body', 400)
          res.writeHead(statusCode, headers)
          res.end(errBody)
          return
        }

        const { to, text } = payload
        if (!to || !text) {
          const { statusCode, body: errBody, headers } = errorResponse('Missing "to" or "text"', 400)
          res.writeHead(statusCode, headers)
          res.end(errBody)
          return
        }

        const result = await gateway.sendMessage(to, text)
        const httpStatus = result.ok ? 200 : 502
        const { body: respBody, headers } = jsonResponse(
          {
            ok: result.ok,
            messageId: result.messageId,
            conversationId: result.conversationId,
            contactId: result.contactId,
            status: result.status,
            ...(result.error ? { error: result.error } : {}),
          },
          httpStatus,
        )
        res.writeHead(httpStatus, headers)
        res.end(respBody)
        return
      }

      const { statusCode, body: errBody, headers } = errorResponse('Not found', 404)
      res.writeHead(statusCode, headers)
      res.end(errBody)
    } catch (error: any) {
      log('error', 'Unhandled request error', error)
      const { statusCode, body: errBody, headers } = errorResponse('Internal server error', 500)
      res.writeHead(statusCode, headers)
      res.end(errBody)
    }
  }
}
