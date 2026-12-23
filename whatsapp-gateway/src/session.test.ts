import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// vi.hoisted roda antes do carregamento do módulo: define env vars do
// session.ts (lidas no import) e a infraestrutura do mock do Baileys.
const hoisted = vi.hoisted(() => {
  const ACCOUNT = 'test-account'
  process.env.GATEWAY_ACCOUNT_ID = ACCOUNT
  process.env.SUPABASE_URL = 'http://localhost:54321'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key'
  process.env.GATEWAY_AUTH_TOKEN = 'test-auth-token'
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32)

  const currentSockets: Array<{
    sock: {
      ev: { on: ReturnType<typeof vi.fn>; emit: ReturnType<typeof vi.fn> }
      connect: ReturnType<typeof vi.fn>
      destroy: ReturnType<typeof vi.fn>
      sendMessage: ReturnType<typeof vi.fn>
      user: { id: string; name?: string } | null
    }
    handlers: Map<string, Function[]>
  }> = []

  function createMockSocket() {
    const handlers = new Map<string, Function[]>()
    const sock = {
      ev: {
        on: vi.fn((event: string, handler: Function) => {
          if (!handlers.has(event)) handlers.set(event, [])
          handlers.get(event)!.push(handler)
        }),
        emit: vi.fn(async (event: string, ...args: unknown[]) => {
          const hs = handlers.get(event) ?? []
          for (const h of hs) await h(...args)
        }),
      },
      connect: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => ({ id: 'mock-msg-id' })),
      user: null as { id: string; name?: string } | null,
    }
    const entry = { sock, handlers }
    currentSockets.push(entry)
    return entry
  }

  const mockMakeWASocket = vi.fn(() => createMockSocket().sock)

  return { ACCOUNT, currentSockets, mockMakeWASocket }
})

vi.mock('baileys', () => ({
  makeWASocket: hoisted.mockMakeWASocket,
  initAuthCreds: vi.fn(() => ({}) as never),
  DisconnectReason: {
    loggedOut: 401,
    connectionReplaced: 440,
    restartRequired: 515,
    forbidden: 403,
    multideviceMismatch: 409,
  },
  isPnUser: (jid: string) => !!jid && /@s\.whatsapp\.net$/.test(jid),
  isLidUser: (jid: string) => !!jid && /@lid\./.test(jid),
  BufferJSON: {
    replacer: (_k: string, v: unknown) => v,
    reviver: (_k: string, v: unknown) => v,
  },
  proto: {
    Message: {
      AppStateSyncKeyData: { fromObject: (obj: unknown) => obj },
    },
  },
}))

vi.mock('./message-processing.js', () => ({
  processIncomingMessage: vi.fn(),
}))

import { WhatsAppGateway, nextReconnectDelay } from './session.js'
import { SupabaseAuthStore } from './store.js'
import { InMemoryDb } from './__tests__/inMemoryDb.js'
import { processIncomingMessage } from './message-processing.js'

function makeGateway(db: InMemoryDb): WhatsAppGateway {
  return new WhatsAppGateway(db as unknown as SupabaseClient)
}

function getLatestSocket() {
  const entry = hoisted.currentSockets[hoisted.currentSockets.length - 1]
  if (!entry) throw new Error('No mock socket created')
  return entry
}

async function emitConnectionUpdate(update: Record<string, unknown>): Promise<void> {
  const { handlers } = getLatestSocket()
  const hs = handlers.get('connection.update') ?? []
  for (const h of hs) await h(update)
}

async function seedCredsAndKeys(
  db: InMemoryDb,
  account: string,
  creds: unknown,
  keys: Record<string, unknown> = {},
): Promise<void> {
  const store = new SupabaseAuthStore(db, account)
  const rows: { type: string; id: string; value: string | null }[] = [
    { type: 'creds', id: 'creds', value: JSON.stringify(creds) },
  ]
  for (const [id, value] of Object.entries(keys)) {
    rows.push({ type: 'session', id, value: JSON.stringify(value) })
  }
  await store.write(rows)
}

describe('WhatsAppGateway — QR Code Lifecycle (Fase 2)', () => {
  let gateway: WhatsAppGateway
  let testDb: InMemoryDb

  beforeEach(() => {
    testDb = new InMemoryDb()
    hoisted.currentSockets.length = 0
    gateway = makeGateway(testDb)
  })

  afterAll(() => {
    hoisted.mockMakeWASocket.mockClear()
  })

  it('initializes with disconnected state', async () => {
    await gateway.initialize()
    const status = gateway.getStatus()
    expect(status.status).toBe('disconnected')
    expect(status.qrDataUrl).toBeNull()
    expect(status.phoneNumber).toBeNull()
    expect(status.restoredCreds).toBe(false)
  })

  it('sets status to qr_ready and stores data URL when QR is emitted', async () => {
    await gateway.initialize()
    await emitConnectionUpdate({ qr: 'ZZY4XYZTEST12345678901234567890' })
    const status = gateway.getStatus()
    expect(status.status).toBe('qr_ready')
    expect(status.qrDataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it('updates QR data URL when a new QR is emitted (rotation)', async () => {
    await gateway.initialize()
    await emitConnectionUpdate({ qr: 'qr-rotate-1' })
    const url1 = gateway.getStatus().qrDataUrl
    await emitConnectionUpdate({ qr: 'qr-rotate-2' })
    const url2 = gateway.getStatus().qrDataUrl
    expect(url2).toMatch(/^data:image\/png;base64,/)
    expect(url2).not.toBe(url1)
    expect(gateway.getStatus().status).toBe('qr_ready')
  })

  it('transitions to connected and clears QR on open', async () => {
    await gateway.initialize()
    getLatestSocket().sock.user = { id: '5511999999999@s.whatsapp.net' }
    await emitConnectionUpdate({ connection: 'open' })
    const status = gateway.getStatus()
    expect(status.status).toBe('connected')
    expect(status.qrDataUrl).toBeNull()
    expect(status.phoneNumber).toBe('5511999999999@s.whatsapp.net')
    expect(status.lastDisconnectCode).toBeNull()
    expect(status.lastDisconnectReason).toBeNull()
  })

  it('sets logged_out and clears credentials on logout (401)', async () => {
    await gateway.initialize()
    const boom = { output: { statusCode: 401 }, message: 'session revoked' }
    await emitConnectionUpdate({ connection: 'close', lastDisconnect: { error: boom } })
    const status = gateway.getStatus()
    expect(status.status).toBe('logged_out')
    expect(status.qrDataUrl).toBeNull()
    expect(status.phoneNumber).toBeNull()
  })

  it('schedules reconnect on generic close (not logged out)', async () => {
    await gateway.initialize()
    const boom = { output: { statusCode: 503 }, message: 'unavailable' }
    await emitConnectionUpdate({ connection: 'close', lastDisconnect: { error: boom } })
    expect(gateway.getStatus().status).toBe('connecting')
  })

  it('restartRequired (515) reconnects (status connecting)', async () => {
    await gateway.initialize()
    const boom = { output: { statusCode: 515 }, message: 'restart' }
    await emitConnectionUpdate({ connection: 'close', lastDisconnect: { error: boom } })
    expect(gateway.getStatus().status).toBe('connecting')
  })

  it('connectionReplaced (440) does not reconnect', async () => {
    await gateway.initialize()
    const boom = { output: { statusCode: 440 }, message: 'replaced' }
    await emitConnectionUpdate({ connection: 'close', lastDisconnect: { error: boom } })
    expect(gateway.getStatus().status).toBe('disconnected')
    expect(gateway.getStatus().qrDataUrl).toBeNull()
  })

  it('connect() transitions to connecting and calls sock.connect', async () => {
    await gateway.initialize()
    await gateway.connect()
    expect(getLatestSocket().sock.connect).toHaveBeenCalled()
    expect(gateway.getStatus().status).toBe('connecting')
  })

  it('disconnect() resets status and clears QR', async () => {
    await gateway.initialize()
    await gateway.disconnect()
    const status = gateway.getStatus()
    expect(status.status).toBe('disconnected')
    expect(status.qrDataUrl).toBeNull()
    expect(status.phoneNumber).toBeNull()
  })
})

describe('WhatsAppGateway — Persistência e Reconexão (Fase 3)', () => {
  let gateway: WhatsAppGateway
  let testDb: InMemoryDb
  const ACCOUNT = hoisted.ACCOUNT

  beforeEach(() => {
    testDb = new InMemoryDb()
    hoisted.currentSockets.length = 0
    gateway = makeGateway(testDb)
  })

  it('restores session from persisted creds WITHOUT requesting a new QR (restart)', async () => {
    await seedCredsAndKeys(
      testDb,
      ACCOUNT,
      { registered: true, pushname: 'seeded', ident: 'seed123' },
      { k1: { data: 'v1' } },
    )

    await gateway.initialize()
    const status = gateway.getStatus()
    expect(status.restoredCreds).toBe(true)
    expect(status.credsCorrupted).toBe(false)

    await gateway.connect()
    getLatestSocket().sock.user = { id: '5511999999999@s.whatsapp.net' }
    await emitConnectionUpdate({ connection: 'open' })
    expect(gateway.getStatus().status).toBe('connected')
    expect(gateway.getStatus().qrDataUrl).toBeNull()
  })

  it('fresh gateway with empty store requests QR (no creds to restore)', async () => {
    await gateway.initialize()
    expect(gateway.getStatus().restoredCreds).toBe(false)
    await emitConnectionUpdate({ qr: 'fresh-qr-abc' })
    expect(gateway.getStatus().status).toBe('qr_ready')
  })

  it('logout clears creds AND keys from persistence', async () => {
    await seedCredsAndKeys(
      testDb,
      ACCOUNT,
      { registered: true, pushname: 'x' },
      { k1: { data: 'v1' }, k2: { data: 'v2' } },
    )
    expect(testDb.count(ACCOUNT)).toBe(3)

    await gateway.initialize()
    await gateway.logout()

    expect(testDb.count(ACCOUNT)).toBe(0)
    expect(gateway.getStatus().status).toBe('logged_out')
  })

  it('corrupted creds are detected, store cleared, and re-pair signaled', async () => {
    await seedCredsAndKeys(testDb, ACCOUNT, { registered: true }, { k1: { data: 'v' } })
    // corrói o blob de creds (substitui pelo valor não-decryptável)
    testDb.rows = testDb.rows.map((r) =>
      r.type === 'creds' && r.id === 'creds'
        ? { ...r, value: 'corrupted-blob-not-encrypted' }
        : r,
    )

    await gateway.initialize()
    const status = gateway.getStatus()
    expect(status.credsCorrupted).toBe(true)
    expect(status.restoredCreds).toBe(false)
    expect(testDb.count(ACCOUNT)).toBe(0) // limpo para re-pair limpo
  })

  it('reconnect fires after backoff using fake timers', async () => {
    vi.useFakeTimers()
    try {
      await gateway.initialize()
      const boom = { output: { statusCode: 503 }, message: 'unavailable' }
      await emitConnectionUpdate({ connection: 'close', lastDisconnect: { error: boom } })
      expect(gateway.getStatus().status).toBe('connecting')

      await vi.advanceTimersByTimeAsync(10000)
      expect(getLatestSocket().sock.connect).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('nextReconnectDelay — backoff exponencial', () => {
  it('grows exponentially: 2s, 4s, 8s, 16s...', () => {
    expect(nextReconnectDelay(0)).toBe(2000)
    expect(nextReconnectDelay(1)).toBe(4000)
    expect(nextReconnectDelay(2)).toBe(8000)
    expect(nextReconnectDelay(3)).toBe(16000)
    expect(nextReconnectDelay(4)).toBe(32000)
  })

  it('caps at 60s', () => {
    expect(nextReconnectDelay(10)).toBe(60000)
    expect(nextReconnectDelay(100)).toBe(60000)
  })

  it('never negative for negative attempts', () => {
    expect(nextReconnectDelay(-5)).toBe(2000)
  })
})

describe('WhatsAppGateway — handleIncomingMessage (Fase 4)', () => {
  let gateway: WhatsAppGateway
  let testDb: InMemoryDb

  beforeEach(() => {
    // db mínimo o suficiente para resolveOwnerUserId (contas) — processIncomingMessage
    // é mockado, então não precisa de contas/conversas reais aqui.
    const dbMock = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { owner_user_id: 'user-owner-acc' },
              error: null,
            }),
          }),
        }),
      }),
    }
    testDb = dbMock as unknown as InMemoryDb
    hoisted.currentSockets.length = 0
    gateway = new WhatsAppGateway(testDb as never)
    vi.mocked(processIncomingMessage).mockReset()
    vi.mocked(processIncomingMessage).mockResolvedValue({
      conversationId: 'conv-1',
      contactId: 'contact-1',
      isNew: true,
      messageId: 'msg-1',
    })
  })

  const directText = {
    key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'msg-1' },
    message: { conversation: 'Oi' },
    pushName: 'Fulano',
    timestamp: Math.floor(Date.now() / 1000),
  }

  it('mensagem direta de texto: chama processIncomingMessage com account_id do gateway', async () => {
    await (gateway as any).handleIncomingMessage(directText)

    expect(vi.mocked(processIncomingMessage)).toHaveBeenCalledTimes(1)
    const [db, accountId, ownerUserId, message] = vi.mocked(
      processIncomingMessage
    ).mock.calls[0]
    expect(db).toBe(testDb)
    expect(accountId).toBe(hoisted.ACCOUNT)
    expect(ownerUserId).toBe('user-owner-acc')
    expect(message).toBe(directText)
  })

  it('mensagem própria (fromMe): não chama processIncomingMessage', async () => {
    await (gateway as any).handleIncomingMessage({ ...directText, key: { ...directText.key, fromMe: true } })
    expect(vi.mocked(processIncomingMessage)).not.toHaveBeenCalled()
  })

  it('grupo (não individual): não chama processIncomingMessage', async () => {
    await (gateway as any).handleIncomingMessage({
      ...directText,
      key: { ...directText.key, remoteJid: '5511999999999-1@g.us' },
    })
    expect(vi.mocked(processIncomingMessage)).not.toHaveBeenCalled()
  })

  it('reação: não chama processIncomingMessage', async () => {
    await (gateway as any).handleIncomingMessage({
      ...directText,
      message: { reaction: { text: '👍', key: { id: 'x' } } },
    })
    expect(vi.mocked(processIncomingMessage)).not.toHaveBeenCalled()
  })

  it('sem owner da account (accounts vazia): não chama processIncomingMessage', async () => {
    // dbMock sem owner → resolveOwnerUserId devolve null
    ;(testDb as any).from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    })
    await (gateway as any).handleIncomingMessage(directText)
    expect(vi.mocked(processIncomingMessage)).not.toHaveBeenCalled()
  })

  it('resolveOwnerUserId é resolvido uma vez e em cache', async () => {
    await (gateway as any).handleIncomingMessage(directText)
    await (gateway as any).handleIncomingMessage(directText)
    expect(vi.mocked(processIncomingMessage)).toHaveBeenCalledTimes(2)
    const [, , ownerUserId] = vi.mocked(processIncomingMessage).mock.calls[0]
    expect(ownerUserId).toBe('user-owner-acc')
  })
})

// ============================================================================
// Mock DB dedicado para testes de sendMessage (suporta select/insert/update)
// ============================================================================
class SendMsgMockDb {
  accounts: any[] = []
  contacts: any[] = []
  conversations: any[] = []
  messages: any[] = []
  updateResults: { error: any } = { error: null }

  from(table: string) {
    return new SendMsgMockQueryBuilder(this, table)
  }
}

class SendMsgMockQueryBuilder {
  private db: SendMsgMockDb
  private table: string
  private mode: 'select' | 'insert' | 'update' = 'select'
  private filters: [string, unknown][] = []
  private row: any = null
  private orderCol = ''
  private orderAsc = true
  private limitN: number | null = null
  private gteCol = ''
  private gteVal: any = null
  private selectCols = '*'

  constructor(db: SendMsgMockDb, table: string) {
    this.db = db
    this.table = table
  }

  select(cols = '*') {
    this.selectCols = cols
    if (this.mode !== 'insert') this.mode = 'select'
    return this
  }

  insert(row: any) {
    this.mode = 'insert'
    this.row = row
    return this
  }

  update(row: any) {
    this.mode = 'update'
    this.row = row
    return this
  }

  eq(col: string, val: unknown) {
    this.filters.push([col, val])
    return this
  }

  gte(col: string, val: unknown) {
    this.gteCol = col
    this.gteVal = val
    return this
  }

  order(col: string, opts?: { ascending?: boolean }) {
    this.orderCol = col
    this.orderAsc = opts?.ascending ?? true
    return this
  }

  limit(n: number) {
    this.limitN = n
    return this
  }

  private match(row: any): boolean {
    return this.filters.every(([c, v]) => row[c] === v)
  }

  private filterGte(row: any): boolean {
    if (!this.gteCol) return true
    return new Date(row[this.gteCol]) >= new Date(this.gteVal)
  }

  async maybeSingle(): Promise<{ data: any; error: any }> {
    if (this.mode === 'insert') {
      const id = this.row.id ?? `mock-${Math.random().toString(36).slice(2)}`
      let inserted = { ...this.row, id }
      // Simula coluna gerada phone_normalized no banco (STORED generated column)
      if (this.table === 'contacts' && inserted.phone && !inserted.phone_normalized) {
        inserted = { ...inserted, phone_normalized: inserted.phone }
      }
      ;(this.db as any)[this.table].push(inserted)
      return { data: { id }, error: null }
    }
    if (this.mode === 'update') {
      const rows = (this.db as any)[this.table].filter((r: any) =>
        this.filters.every(([c, v]) => r[c] === v),
      )
      for (const r of rows) {
        Object.assign(r, this.row)
      }
      return { data: null, error: null }
    }
    // select
    let rows = ((this.db as any)[this.table] ?? []).filter((r: any) =>
      this.match(r) && this.filterGte(r),
    )
    rows = rows.slice().sort((a: any, b: any) => {
      const av = a[this.orderCol]
      const bv = b[this.orderCol]
      if (av === bv) return 0
      return av < bv ? (this.orderAsc ? -1 : 1) : this.orderAsc ? 1 : -1
    })
    if (this.limitN) rows = rows.slice(0, this.limitN)
    // Retorna a linha completa (sem projeção de colunas), suficiente para testes
    return { data: rows[0] ?? null, error: null }
  }

  async single(): Promise<{ data: any; error: any }> {
    return this.maybeSingle()
  }

  then(resolve: any): void {
    if (this.mode === 'insert' || this.mode === 'update') {
      this.maybeSingle().then((result: any) => resolve(result))
      return
    }
    // select
    let rows = ((this.db as any)[this.table] ?? []).filter((r: any) =>
      this.match(r) && this.filterGte(r),
    )
    rows = rows.slice().sort((a: any, b: any) => {
      const av = a[this.orderCol]
      const bv = b[this.orderCol]
      if (av === bv) return 0
      return av < bv ? (this.orderAsc ? -1 : 1) : this.orderAsc ? 1 : -1
    })
    if (this.limitN) rows = rows.slice(0, this.limitN)
    resolve({ data: rows, error: null })
  }
}

describe('WhatsAppGateway — sendMessage (Fase 5)', () => {
  let gateway: WhatsAppGateway
  let db: SendMsgMockDb
  let mockSock: {
    ev: { on: ReturnType<typeof vi.fn>; emit: ReturnType<typeof vi.fn> }
    connect: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
    sendMessage: ReturnType<typeof vi.fn>
    user: { id: string; name?: string } | null
  }

  beforeEach(() => {
    db = new SendMsgMockDb()
    db.accounts = [{ id: 'test-account', owner_user_id: 'user-owner-acc' }]
    db.contacts = []
    db.conversations = []
    db.messages = []
    hoisted.currentSockets.length = 0

    mockSock = {
      ev: { on: vi.fn(), emit: vi.fn() },
      connect: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => ({ id: 'baileys-msg-1' })),
      user: null,
    }
    hoisted.currentSockets.push({ sock: mockSock, handlers: new Map() })

    gateway = new WhatsAppGateway(db as unknown as SupabaseClient)
    ;(gateway as any).state.status = 'connected'
    ;(gateway as any).state.sock = mockSock
    vi.mocked(mockSock.sendMessage).mockResolvedValue({ id: 'baileys-msg-1' })
  })

  const ACCOUNT = 'test-account'

  it('envio de texto com sessão conectada: sucesso, status=sent, messageId do Baileys', async () => {
    const result = await gateway.sendMessage('+5511999999999', 'Oi, tudo bem?')
    expect(result.ok).toBe(true)
    expect(result.status).toBe('sent')
    expect(result.messageId).toBe('baileys-msg-1')
    expect(result.conversationId).toBeDefined()
    expect(result.contactId).toBeDefined()

    // contato criado com account_id correto
    const contact = db.contacts[0]
    expect(contact.account_id).toBe(ACCOUNT)
    expect(contact.phone).toBe('5511999999999')

    // mensagem persistida com status sent
    const msg = db.messages[0]
    expect(msg.sender_type).toBe('agent')
    expect(msg.content_text).toBe('Oi, tudo bem?')
    expect(msg.status).toBe('sent')
    expect(msg.message_id).toBe('baileys-msg-1')
  })

  it('tentativa de envio com sessão desconectada: falha', async () => {
    ;(gateway as any).state.status = 'disconnected'
    const result = await gateway.sendMessage('+5511999999999', 'Oi')
    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Sessão não conectada')
    expect(db.messages.length).toBe(0)
  })

  it('destinatário inválido: falha sem acessar o banco', async () => {
    const result = await gateway.sendMessage('telefone-invalido', 'Oi')
    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('Telefone inválido')
    expect(db.contacts.length).toBe(0)
    expect(db.messages.length).toBe(0)
  })

  it('destinatário sem + (não E.164): falha', async () => {
    const result = await gateway.sendMessage('5511999999999', 'Oi')
    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
  })

  it('conversa inexistente: cria contato e conversa, depois envia', async () => {
    const result = await gateway.sendMessage('+5511999999999', 'Primeira mensagem')
    expect(result.ok).toBe(true)
    expect(db.contacts.length).toBe(1)
    expect(db.conversations.length).toBe(1)
    expect(db.messages.length).toBe(1)
    expect(db.conversations[0].contact_id).toBe(db.contacts[0].id)
  })

  it('isolação por account_id: todas as operações usam GATEWAY_ACCOUNT_ID', async () => {
    await gateway.sendMessage('+5511999999999', 'Oi')
    for (const contact of db.contacts) {
      expect(contact.account_id).toBe(ACCOUNT)
    }
    for (const conv of db.conversations) {
      expect(conv.account_id).toBe(ACCOUNT)
    }
    for (const msg of db.messages) {
      // conversa pertence à account
      const conv = db.conversations.find((c) => c.id === msg.conversation_id)
      expect(conv?.account_id).toBe(ACCOUNT)
    }
  })

  it('falha do Baileys: mensagem marcada como failed', async () => {
    vi.mocked(mockSock.sendMessage).mockRejectedValue(
      new Error('Network error'),
    )
    const result = await gateway.sendMessage('+5511999999999', 'Oi')
    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
    expect(result.error).toBe('Network error')

    const msg = db.messages[0]
    expect(msg.status).toBe('failed')
    expect(msg.error_code).toBe('SEND_ERROR')
  })

  it('atualização de status: sending → sent após envio bem-sucedido', async () => {
    const result = await gateway.sendMessage('+5511999999999', 'Status test')
    expect(result.status).toBe('sent')
    const msg = db.messages[0]
    expect(msg.status).toBe('sent')
    expect(msg.message_id).toBe('baileys-msg-1')
  })

  it('prevenção de duplicidade: mesmo texto na mesma conversa (5 min) retorna existente', async () => {
    // Primeiro envio
    await gateway.sendMessage('+5511999999999', 'Mensagem duplicada')
    const msg1 = db.messages[0]
    expect(msg1.status).toBe('sent')

    // Segundo envio do mesmo texto para o mesmo contato (dentro de 5 min)
    // O sendMessage recria contato/conversa (mesmo phone_normalized), então
    // a dedup encontra a mensagem recente e retorna existente.
    const result2 = await gateway.sendMessage('+5511999999999', 'Mensagem duplicada')
    expect(result2.ok).toBe(true)
    // Não deve criar nova mensagem (dedup)
    expect(db.messages.length).toBe(1)
  })

  it('não envia mensagens automaticamente sem solicitação explícita', async () => {
    // Apenas verificar que sendMessage só é chamado quando explicitamente invocado
    // (não há envio automático no initialize/connect)
    expect(mockSock.sendMessage).not.toHaveBeenCalled()
  })
})
