import { describe, it, expect, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  extractPhone,
  classifyContent,
  processIncomingMessage,
  type ProcessedMessage,
  type ProcessResult,
} from './message-processing.js'

// ============================================================================
// Mock do cliente Supabase (service role). Registra chamadas e devolve
// resultados configuráveis, persistindo inserts para simular leituras
// posteriores (reuso de contato/conversa e idempotência).
// ============================================================================
type Filter = [string, unknown]

class MockQueryBuilder {
  db: MockDb
  table: string
  mode: 'select' | 'insert' = 'select'
  selectCols = '*'
  filters: Filter[] = []
  insertRow: any = null
  orderCol = ''
  orderAsc = true
  limitN: number | null = null

  constructor(db: MockDb, table: string) {
    this.db = db
    this.table = table
  }

  select(cols = '*') {
    this.selectCols = cols
    // .insert().select() projeta colunas da inserção, não vira um select.
    if (this.mode !== 'insert') this.mode = 'select'
    return this
  }

  insert(row: any) {
    this.mode = 'insert'
    this.insertRow = row
    return this
  }

  eq(col: string, val: unknown) {
    this.filters.push([col, val])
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

  private insertResultId(): any {
    return this.insertRow.id ?? `mock-${Math.random().toString(36).slice(2)}`
  }

  private persistInsert(resultId: any) {
    const row = { ...this.insertRow, id: resultId }
    // phone_normalized é coluna gerada (digits-only de phone), espelha o Postgres.
    if (row.phone && row.phone_normalized === undefined) {
      row.phone_normalized = String(row.phone).replace(/\D/g, '')
    }
    ;(this.db.rows[this.table] ??= []).push(row)
  }

  async maybeSingle(): Promise<{ data: any; error: any }> {
    this.db.recordCall(this.table, this.mode, {
      selectCols: this.selectCols,
      filters: this.filters,
      insertRow: this.insertRow,
      order: { col: this.orderCol, asc: this.orderAsc },
      limit: this.limitN,
    })

    if (this.mode === 'insert') {
      const res = this.db.nextInsertResult(this.table, this.insertRow)
      if (res.data) this.persistInsert(res.data.id)
      return res
    }

    // select
    const rows = (this.db.rows[this.table] ?? []).filter((r) => this.match(r))
    const sorted = rows.slice().sort((a, b) => {
      const av = a[this.orderCol]
      const bv = b[this.orderCol]
      if (av === bv) return 0
      return av < bv ? (this.orderAsc ? -1 : 1) : this.orderAsc ? 1 : -1
    })
    const taken = this.limitN ? sorted.slice(0, this.limitN) : sorted
    return { data: taken[0] ?? null, error: null }
  }

  async single(): Promise<{ data: any; error: any }> {
    this.db.recordCall(this.table, this.mode, {
      selectCols: this.selectCols,
      filters: this.filters,
      insertRow: this.insertRow,
      order: { col: this.orderCol, asc: this.orderAsc },
      limit: this.limitN,
    })
    const res = this.db.nextInsertResult(this.table, this.insertRow)
    if (res.data) this.persistInsert(res.data.id)
    return res
  }
}

class MockDb {
  rows: Record<string, any[]> = {}
  private insertQueue: Record<string, { data: any; error: any }[]> = {}
  private rpcResult: Record<string, { error: any }> = {}
  calls: Array<{ table: string; method: string; args: any }> = []
  rpcCalls: Array<{ func: string; params: any }> = []

  from(table: string) {
    return new MockQueryBuilder(this, table)
  }

  rpc(func: string, params: any) {
    this.rpcCalls.push({ func, params })
    return Promise.resolve(this.rpcResult[func] ?? { error: null })
  }

  recordCall(table: string, mode: string, args: any) {
    this.calls.push({ table, method: mode, args })
  }

  setInsertResult(table: string, result: { data: any; error: any }) {
    ;(this.insertQueue[table] ??= []).push(result)
  }

  setRpcResult(func: string, result: { error: any }) {
    this.rpcResult[func] = result
  }

  nextInsertResult(table: string, row: any) {
    const queue = this.insertQueue[table]
    if (!queue || queue.length === 0) {
      const id = row.id ?? `mock-${Math.random().toString(36).slice(2)}`
      return { data: { id }, error: null }
    }
    return queue.shift()!
  }
}

function textMessage(messageId = 'msg-1', phone = '5511999999999') {
  return {
    key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id: messageId },
    message: { conversation: 'Oi, tudo bem?' },
    pushName: 'Fulano',
    timestamp: Math.floor(Date.now() / 1000),
  }
}

function mediaMessage(messageId = 'msg-2', phone = '5511999999999') {
  return {
    key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id: messageId },
    message: {
      imageMessage: { caption: 'Foto do produto', mimetype: 'image/jpeg' },
    },
    pushName: 'Fulano',
    timestamp: Math.floor(Date.now() / 1000),
  }
}

function lidMessage(
  messageId = 'msg-lid-1',
  phone = '5511999999999',
  remoteJidAlt?: string
) {
  return {
    key: {
      remoteJid: 'ABCD1234@lid.whatsapp.net',
      fromMe: false,
      id: messageId,
      ...(remoteJidAlt ? { remoteJidAlt } : {}),
    },
    message: { conversation: 'Mensagem do dispositivo vinculado' },
    pushName: 'Fulano',
    timestamp: Math.floor(Date.now() / 1000),
  }
}

describe('message-processing — extractPhone', () => {
  it('extrai dígitos de um remoteJid individual', () => {
    expect(extractPhone('5511999999999@s.whatsapp.net')).toBe('5511999999999')
  })

  it('remove sufixo e não-dígitos', () => {
    expect(extractPhone('+55 (11) 99999-9999@s.whatsapp.net')).toBe('5511999999999')
  })

  it('retorna null para undefined', () => {
    expect(extractPhone(undefined)).toBeNull()
    expect(extractPhone('')).toBeNull()
  })

  it('aceita exclusivamente JIDs @s.whatsapp.net', () => {
    expect(extractPhone('5511999999999@s.whatsapp.net')).toBe('5511999999999')
  })

  it('rejeita LID (@lid.whatsapp.net) sem converter em telefone', () => {
    expect(extractPhone('ABCD1234@lid.whatsapp.net')).toBeNull()
    expect(extractPhone('5511999999999@lid.whatsapp.net')).toBeNull()
  })

  it('rejeita grupos (@g.us)', () => {
    expect(extractPhone('5511999999999-1234567@g.us')).toBeNull()
  })

  it('rejeita sufixos desconhecidos', () => {
    expect(extractPhone('5511999999999@unknown')).toBeNull()
    expect(extractPhone('5511999999999')).toBeNull()
  })
})

describe('message-processing — classifyContent (sem corromper mídia)', () => {
  it('texto simples', () => {
    const { contentType, contentText, mediaUrl } = classifyContent({
      message: { conversation: 'olá' },
    })
    expect(contentType).toBe('text')
    expect(contentText).toBe('olá')
    expect(mediaUrl).toBeNull()
  })

  it('extendedTextMessage → texto', () => {
    const { contentType, contentText } = classifyContent({
      message: { extendedTextMessage: { text: 'resposta citada' } },
    })
    expect(contentType).toBe('text')
    expect(contentText).toBe('resposta citada')
  })

  it('imagem → content_type=image, caption em content_text, media_url=null, sem bytes', () => {
    const { contentType, contentText, mediaUrl } = classifyContent({
      message: { imageMessage: { caption: 'Foto', mimetype: 'image/jpeg' } },
    })
    expect(contentType).toBe('image')
    expect(contentText).toBe('Foto')
    expect(mediaUrl).toBeNull()
    expect(contentText).not.toContain('mimetype')
    expect(contentText).not.toContain('image/jpeg')
  })

  it('documento → document + caption/nome, sem corromper', () => {
    const { contentType, contentText } = classifyContent({
      message: {
        documentMessage: { caption: 'PDF', fileName: 'arquivo.pdf', mimetype: 'application/pdf' },
      },
    })
    expect(contentType).toBe('document')
    expect(contentText).toBe('PDF')
    expect(contentText).not.toContain('application/pdf')
  })

  it('áudio/vídeo/localização classificados, content_text null', () => {
    expect(classifyContent({ message: { audioMessage: {} } }).contentType).toBe('audio')
    expect(classifyContent({ message: { videoMessage: {} } }).contentType).toBe('video')
    expect(classifyContent({ message: { locationMessage: {} } }).contentType).toBe('location')
    expect(classifyContent({ message: { audioMessage: {} } }).contentText).toBeNull()
  })

  it('tipo desconhecido → text fallback sem content_text (não corrompe)', () => {
    const { contentType, contentText } = classifyContent({
      message: { someWeirdType: { binary: 'deadbeef' } },
    })
    expect(contentType).toBe('text')
    expect(contentText).toBeNull()
  })
})

describe('message-processing — processIncomingMessage', () => {
  let db: MockDb
  let dbTyped!: SupabaseClient

  beforeEach(() => {
    db = new MockDb()
    dbTyped = db as unknown as SupabaseClient
    db.rows['accounts'] = [
      { id: 'acc-1', owner_user_id: 'user-owner-1' },
      { id: 'acc-2', owner_user_id: 'user-owner-2' },
    ]
    db.rows['contacts'] = []
    db.rows['conversations'] = []
    db.rows['messages'] = []
    db.setRpcResult('bump_conversation_on_inbound', { error: null })
  })

  const ACCOUNT = 'acc-1'
  const OWNER = 'user-owner-1'

  it('mensagem de texto nova: cria contato, conversa, mensagem e bump — uma única vez', async () => {
    const result = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      textMessage('msg-text-1')
    )) as ProcessResult

    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage
    expect(pm.isNew).toBe(true)
    expect(pm.messageId).toBe('msg-text-1')

    const contactInsert = db.calls.find(
      (c) => c.table === 'contacts' && c.method === 'insert'
    )
    expect(contactInsert).toBeDefined()
    expect(contactInsert!.args.insertRow.account_id).toBe(ACCOUNT)
    expect(contactInsert!.args.insertRow.user_id).toBe(OWNER)
    expect(contactInsert!.args.insertRow.phone).toBe('5511999999999')

    const convInsert = db.calls.find(
      (c) => c.table === 'conversations' && c.method === 'insert'
    )
    expect(convInsert).toBeDefined()
    expect(convInsert!.args.insertRow.account_id).toBe(ACCOUNT)

    const msgInsert = db.calls.find((c) => c.table === 'messages' && c.method === 'insert')
    expect(msgInsert).toBeDefined()
    expect(msgInsert!.args.insertRow.sender_type).toBe('customer')
    expect(msgInsert!.args.insertRow.message_id).toBe('msg-text-1')
    expect(msgInsert!.args.insertRow.content_type).toBe('text')
    expect(msgInsert!.args.insertRow.content_text).toBe('Oi, tudo bem?')
    expect(msgInsert!.args.insertRow.media_url).toBeNull()

    expect(db.rpcCalls.length).toBe(1)
    expect(db.rpcCalls[0].func).toBe('bump_conversation_on_inbound')
    expect(db.rpcCalls[0].params.p_conversation_id).toBe(pm.conversationId)
    expect(db.rpcCalls[0].params.p_last_message_text).toBe('Oi, tudo bem?')
  })

  it('replay/duplicidade: mesma message_id → isNew=false e bump NÃO repetido', async () => {
    const msg = textMessage('msg-dup-1')

    db.setInsertResult('messages', { data: { id: 'm1' }, error: null })
    const r1 = (await processIncomingMessage(dbTyped, ACCOUNT, OWNER, msg)) as ProcessResult
    expect('skipped' in r1).toBe(false)
    expect((r1 as ProcessedMessage).isNew).toBe(true)

    db.setInsertResult('messages', { data: null, error: null })
    const r2 = (await processIncomingMessage(dbTyped, ACCOUNT, OWNER, msg)) as ProcessResult
    expect('skipped' in r2).toBe(false)
    expect((r2 as ProcessedMessage).isNew).toBe(false)
    expect((r2 as ProcessedMessage).conversationId).toBe(
      (r1 as ProcessedMessage).conversationId
    )

    const contactInserts = db.calls.filter((c) => c.table === 'contacts' && c.method === 'insert')
    const convInserts = db.calls.filter((c) => c.table === 'conversations' && c.method === 'insert')
    expect(contactInserts.length).toBe(1)
    expect(convInserts.length).toBe(1)

    expect(db.rpcCalls.length).toBe(1)
  })

  it('contato já existente: reutiliza, não recria', async () => {
    db.rows['contacts'].push({
      id: 'contact-existing',
      account_id: ACCOUNT,
      user_id: OWNER,
      phone: '5511999999999',
      phone_normalized: '5511999999999',
    })
    db.rows['conversations'].push({
      id: 'conv-existing',
      account_id: ACCOUNT,
      user_id: OWNER,
      contact_id: 'contact-existing',
    })

    const result = (await processIncomingMessage(dbTyped, ACCOUNT, OWNER, textMessage('msg-ex-1'))) as ProcessResult
    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage
    expect(pm.contactId).toBe('contact-existing')
    expect(pm.conversationId).toBe('conv-existing')
    expect(pm.isNew).toBe(true)

    expect(db.calls.filter((c) => c.table === 'contacts' && c.method === 'insert')).toHaveLength(0)
    expect(db.calls.filter((c) => c.table === 'conversations' && c.method === 'insert')).toHaveLength(0)
    expect(db.rpcCalls.length).toBe(1)
  })

  it('mensagem de mídia: não corrompe conteúdo (caption apenas)', async () => {
    db.setInsertResult('messages', { data: { id: 'm-img' }, error: null })
    const result = (await processIncomingMessage(dbTyped, ACCOUNT, OWNER, mediaMessage('msg-img-1'))) as ProcessResult
    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage

    const msgInsert = db.calls.find((c) => c.table === 'messages' && c.method === 'insert')
    expect(msgInsert).toBeDefined()
    expect(msgInsert!.args.insertRow.content_type).toBe('image')
    expect(msgInsert!.args.insertRow.content_text).toBe('Foto do produto')
    expect(msgInsert!.args.insertRow.media_url).toBeNull()
    expect(msgInsert!.args.insertRow.content_text).not.toContain('mimetype')
    expect(msgInsert!.args.insertRow.content_text).not.toContain('image/jpeg')
    expect(pm.isNew).toBe(true)
  })

  it('falha na inserção da mensagem propaga (gateway trata com try/catch)', async () => {
    db.setInsertResult('messages', { data: null, error: { code: '42501', message: 'permissão negada' } })
    await expect(
      processIncomingMessage(dbTyped, ACCOUNT, OWNER, textMessage('msg-err-1'))
    ).rejects.toThrow()
    expect(db.rpcCalls.length).toBe(0)
  })

  it('isolamento por account_id: account diferente usa contatos/conversas próprias', async () => {
    db.rows['contacts'].push({
      id: 'contact-acc2',
      account_id: 'acc-2',
      user_id: 'user-owner-2',
      phone: '5511999999999',
      phone_normalized: '5511999999999',
    })

    const result = (await processIncomingMessage(
      dbTyped,
      'acc-2',
      'user-owner-2',
      textMessage('msg-iso-1')
    )) as ProcessResult
    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage
    expect(pm.contactId).toBe('contact-acc2')

    for (const call of db.calls) {
      if (call.args.insertRow && call.args.insertRow.account_id) {
        expect(call.args.insertRow.account_id).toBe('acc-2')
      }
      if (call.args.filters) {
        for (const [col, val] of call.args.filters) {
          if (col === 'account_id') expect(val).toBe('acc-2')
        }
      }
    }
  })

  it('ignora mensagem própria (fromMe) sem chamar o banco', async () => {
    const own = textMessage('msg-own-1')
    own.key.fromMe = true
    const result = await processIncomingMessage(dbTyped, ACCOUNT, OWNER, own)
    expect(result).toEqual({ skipped: true })
    expect(db.calls.length).toBe(0)
  })

  it('ignora reação sem chamar o banco', async () => {
    const reaction = {
      key: { remoteJid: '5511999999999@s.whatsapp.net', fromMe: false, id: 'msg-react-1' },
      message: { reaction: { text: '👍', key: { id: 'msg-orig' } } },
      pushName: 'Fulano',
    }
    const result = await processIncomingMessage(dbTyped, ACCOUNT, OWNER, reaction)
    expect(result).toEqual({ skipped: true })
    expect(db.calls.length).toBe(0)
  })

  it('grupo (não individual) é ignorado', async () => {
    const group = {
      key: { remoteJid: '5511999999999-1234567@g.us', fromMe: false, id: 'msg-group-1' },
      message: { conversation: 'oi grupo' },
      pushName: 'Grupo',
    }
    const result = await processIncomingMessage(dbTyped, ACCOUNT, OWNER, group)
    expect(result).toEqual({ skipped: true })
    expect(db.calls.length).toBe(0)
  })

  // ========================================================================
  // Testes obrigatórios de LID (Linked Device)
  // ========================================================================
  it('LID sem remoteJidAlt: mensagem ignorada', async () => {
    const result = await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      lidMessage('msg-lid-no-alt')
    )
    expect(result).toEqual({ skipped: true })
    expect(db.calls.length).toBe(0)
  })

  it('LID com remoteJidAlt inválido: mensagem ignorada', async () => {
    const result = await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      lidMessage('msg-lid-bad-alt', '5511999999999', 'qualquer-coisa@lid.whatsapp.net')
    )
    expect(result).toEqual({ skipped: true })
    expect(db.calls.length).toBe(0)
  })

  it('LID com remoteJidAlt válido: telefone real utilizado, nenhum contato falso criado', async () => {
    db.setInsertResult('messages', { data: { id: 'm-lid' }, error: null })
    const result = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      lidMessage('msg-lid-ok', '5511999999999', '5511999999999@s.whatsapp.net')
    )) as ProcessResult

    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage
    expect(pm.isNew).toBe(true)
    expect(pm.messageId).toBe('msg-lid-ok')

    // O contato deve ser criado com o telefone real (extraído do remoteJidAlt)
    const contactInsert = db.calls.find(
      (c) => c.table === 'contacts' && c.method === 'insert'
    )
    expect(contactInsert).toBeDefined()
    expect(contactInsert!.args.insertRow.phone).toBe('5511999999999')
    expect(contactInsert!.args.insertRow.wa_user_id).toBe(
      '5511999999999@s.whatsapp.net'
    )
    // Nunca deve haver telefone falso do LID
    expect(contactInsert!.args.insertRow.phone).not.toBe('ABCD1234')
    expect(contactInsert!.args.insertRow.wa_user_id).not.toContain('@lid')

    expect(db.rpcCalls.length).toBe(1)
  })

  it('JID normal @s.whatsapp.net: comportamento preservado', async () => {
    db.setInsertResult('messages', { data: { id: 'm-normal' }, error: null })
    const result = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      textMessage('msg-normal-1')
    )) as ProcessResult

    expect('skipped' in result).toBe(false)
    const pm = result as ProcessedMessage
    expect(pm.isNew).toBe(true)
    expect(pm.messageId).toBe('msg-normal-1')
    expect(db.rpcCalls.length).toBe(1)
  })

  it('Mesmo cliente pelo celular principal e dispositivo vinculado: um único contato e uma única conversa', async () => {
    db.setInsertResult('messages', { data: { id: 'm1' }, error: null })
    // Segunda entrega do mesmo (conversation_id, message_id): o índice
    // único da migration 037 ignora o duplicado (ignoreDuplicates).
    db.setInsertResult('messages', { data: null, error: null })

    // 1) Mensagem pelo celular principal
    const r1 = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      textMessage('msg-phone-1', '5511999999999')
    )) as ProcessResult
    expect('skipped' in r1).toBe(false)
    const p1 = r1 as ProcessedMessage
    expect(p1.isNew).toBe(true)

    // 2) Mesma mensagem (mesmo message_id) do dispositivo vinculado —
    //    deve ser tratada como replay/idêntica (mesma conversa)
    const r2 = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      lidMessage('msg-phone-1', '5511999999999', '5511999999999@s.whatsapp.net')
    )) as ProcessResult
    expect('skipped' in r2).toBe(false)
    const p2 = r2 as ProcessedMessage
    expect(p2.isNew).toBe(false) // idempotente: mesmo (conversation_id, message_id)
    expect(p2.conversationId).toBe(p1.conversationId)

    // Não deve haver contato duplicado nem conversa duplicada
    const contactInserts = db.calls.filter(
      (c) => c.table === 'contacts' && c.method === 'insert'
    )
    const convInserts = db.calls.filter(
      (c) => c.table === 'conversations' && c.method === 'insert'
    )
    expect(contactInserts.length).toBe(1)
    expect(convInserts.length).toBe(1)

    // bump deve ser chamado apenas uma vez (não duplica unread_count)
    expect(db.rpcCalls.length).toBe(1)
  })

  it('Nenhum contato criado com telefone falso de LID', async () => {
    const result = await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      lidMessage('msg-lid-no-alt-2')
    )
    expect(result).toEqual({ skipped: true })

    // Nenhum insert de contato nem de conversa
    expect(db.calls.filter((c) => c.table === 'contacts' && c.method === 'insert')).toHaveLength(0)
    expect(db.calls.filter((c) => c.table === 'conversations' && c.method === 'insert')).toHaveLength(0)
    expect(db.rpcCalls.length).toBe(0)
  })

  it('Replays continuam sem duplicar mensagens nem incrementar unread_count novamente', async () => {
    db.setInsertResult('messages', { data: { id: 'm-replay' }, error: null })
    const r1 = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      textMessage('msg-replay-1')
    )) as ProcessResult
    expect('skipped' in r1).toBe(false)
    expect((r1 as ProcessedMessage).isNew).toBe(true)

    // Segunda entrega da mesma mensagem: ignoreDuplicates devolve vazio
    db.setInsertResult('messages', { data: null, error: null })
    const r2 = (await processIncomingMessage(
      dbTyped,
      ACCOUNT,
      OWNER,
      textMessage('msg-replay-1')
    )) as ProcessResult
    expect('skipped' in r2).toBe(false)
    expect((r2 as ProcessedMessage).isNew).toBe(false)

    // bump chamado apenas uma vez
    expect(db.rpcCalls.length).toBe(1)
  })
})
