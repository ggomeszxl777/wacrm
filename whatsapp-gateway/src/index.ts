import { createServer } from 'http'
import { gateway } from './session.js'
import { createRequestHandler } from './handlers.js'
import { log } from './logger.js'

const PORT = Number(process.env.PORT ?? process.env.GATEWAY_PORT ?? 8080)
const AUTH_TOKEN = process.env.GATEWAY_AUTH_TOKEN

if (!AUTH_TOKEN) {
  throw new Error('GATEWAY_AUTH_TOKEN is required')
}

const handler = createRequestHandler(gateway, AUTH_TOKEN)

const server = createServer((req, res) => {
  void handler(req, res).catch((error) => {
    log('error', 'Unhandled request error', error)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Internal server error' }))
    }
  })
})

server.listen(PORT, '0.0.0.0', () => {
  log('info', `WhatsApp gateway HTTP server listening on port ${PORT}`)
  // Inicializa o socket e tenta conectar (usará credenciais salvas se existirem)
  void gateway.initialize().then(async () => {
    try {
      await gateway.connect()
    } catch (error: any) {
      log('warn', 'Initial connect failed (QR code may be required)', error?.message ?? error)
    }
  })
})

process.on('SIGTERM', async () => {
  log('info', 'SIGTERM received, shutting down...')
  await gateway.disconnect()
  server.close()
  process.exit(0)
})

process.on('SIGINT', async () => {
  log('info', 'SIGINT received, shutting down...')
  await gateway.disconnect()
  server.close()
  process.exit(0)
})
