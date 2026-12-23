import { Boom } from '@hapi/boom'
import {
  DisconnectReason,
  makeWASocket,
  type BaileysEventEmitter,
  type WASocket,
} from 'baileys'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseAuthState, SupabaseAuthStore } from './store.js'
import { decrypt, encrypt } from './credentials.js'
import { qrToDataURL } from './qrcode.js'
import { log } from './logger.js'
import { processIncomingMessage } from './message-processing.js'

const ACCOUNT_ID_ENV = process.env.GATEWAY_ACCOUNT_ID
if (!ACCOUNT_ID_ENV) {
  throw new Error('GATEWAY_ACCOUNT_ID is required')
}
const ACCOUNT_ID = ACCOUNT_ID_ENV

const SUPABASE_URL_ENV = process.env.SUPABASE_URL
const SUPABASE_SERVICE_ROLE_KEY_ENV = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!SUPABASE_URL_ENV || !SUPABASE_SERVICE_ROLE_KEY_ENV) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required')
}
const SUPABASE_URL = SUPABASE_URL_ENV
const SUPABASE_SERVICE_ROLE_KEY = SUPABASE_SERVICE_ROLE_KEY_ENV

/**
 * Estado do gateway em memória. Uma única sessão (escopo: 1 conta, 1 número).
 */
export interface GatewayState {
  sock: WASocket | null
  status: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'logged_out'
  qrDataUrl: string | null
  phoneNumber: string | null
  lastDisconnectCode: number | null
  lastDisconnectReason: string | null
  reconnectTimer: NodeJS.Timeout | null
}

/**
 * Delay base (sem jitter) para reconexão dado o nº de tentativas já realizadas.
 * Backoff exponencial: 2s, 4s, 8s... com teto de 60s.
 * Exportado para testes determinísticos.
 */
export function nextReconnectDelay(attempts: number): number {
  const baseDelay = 2000
  const cap = 60000
  return Math.min(cap, baseDelay * Math.pow(2, Math.max(0, attempts)))
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | undefined
  if (!e) return false
  if (e.code === '23505') return true
  return /unique/i.test(String(e.message ?? ''))
}

export class WhatsAppGateway {
  private db: SupabaseClient
  private store: SupabaseAuthStore | null = null
  private state: GatewayState
  private ev: BaileysEventEmitter | null = null
  private connecting = false
  private reconnectAttempts = 0
  private restoredCreds = false
  private credsCorrupted = false
  private ownerUserId: string | null = null

  constructor(db?: SupabaseClient) {
    this.db = db ?? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    this.state = {
      sock: null,
      status: 'disconnected',
      qrDataUrl: null,
      phoneNumber: null,
      lastDisconnectCode: null,
      lastDisconnectReason: null,
      reconnectTimer: null,
    }
  }

  /**
   * Inicializa o auth state do Baileys e cria o socket, mas NÃO conecta ainda.
   * A conexão é estabelecida por connect().
   */
  async initialize(): Promise<void> {
    if (this.state.sock !== null) {
      log('warn', 'Socket already initialized')
      return
    }

    const { state: authState, saveCreds, restoredCreds, credsCorrupted } =
      await createSupabaseAuthState(this.db, ACCOUNT_ID)
    this.store = new SupabaseAuthStore(this.db, ACCOUNT_ID)
    this.restoredCreds = restoredCreds
    this.credsCorrupted = credsCorrupted

    if (restoredCreds) {
      log('info', 'Session restored from persisted credentials (no QR needed)')
    }
    if (credsCorrupted) {
      log('warn', 'Persisted credentials were corrupted and cleared; re-pair required')
    }

    const sock = makeWASocket({
      auth: authState,
      printQRInTerminal: false, // QR é entregue via evento connection.update.qr
    })

    this.ev = sock.ev

    // creds.update: salvo pelo Baileys sempre que credenciais mudam
    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds()
      } catch (error) {
        log('error', 'Failed to save creds', error)
      }
    })

    // connection.update: qr, open, close
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update

      // QR Code recebido do Baileys (não gerado localmente)
      if (qr) {
        try {
          this.state.qrDataUrl = await qrToDataURL(qr)
          this.state.status = 'qr_ready'
          log('info', 'QR code ready for scanning')
        } catch (error) {
          log('error', 'Failed to generate QR code data URL', error)
        }
      }

      if (connection === 'open') {
        this.state.status = 'connected'
        this.state.qrDataUrl = null
        this.state.lastDisconnectCode = null
        this.state.lastDisconnectReason = null
        this.stopReconnectTimer()
        this.reconnectAttempts = 0 // reset backoff on successful connect
        log('info', 'Connected to WhatsApp')
        try {
          const user = sock.user
          if (user) {
            this.state.phoneNumber = user.id
            log('info', `Authenticated as ${user.id}`)
          }
        } catch {
          // user pode não estar disponível imediatamente
        }
      } else if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode
        this.state.lastDisconnectCode = statusCode ?? null
        this.state.lastDisconnectReason = lastDisconnect?.error?.message ?? ''

        if (statusCode === DisconnectReason.loggedOut) {
          // Sessão revogada pelo WhatsApp — exigir novo pareamento via QR Code.
          this.state.status = 'logged_out'
          this.state.qrDataUrl = null
          this.state.phoneNumber = null
          this.state.sock = null
          this.ev = null
          await this.clearPersistedCredentials()
          log('warn', 'Logged out by WhatsApp. Credentials cleared. Re-scan required.')
          // Gerar novo QR Code automaticamente
          this.reconnectAttempts = 0
          this.scheduleReconnect()
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          this.state.status = 'disconnected'
          this.state.qrDataUrl = null
          log('warn', 'Connection replaced by another client. Not reconnecting.')
        } else if (statusCode === DisconnectReason.restartRequired) {
          // 515 após pareamento — reconectar imediatamente (backoff já resetado).
          log('info', 'Restart required after pairing. Reconnecting immediately.')
          this.state.status = 'connecting'
          this.state.sock = null
          this.ev = null
          this.reconnectAttempts = 0
          this.scheduleReconnect()
        } else if (
          statusCode === DisconnectReason.forbidden ||
          statusCode === DisconnectReason.multideviceMismatch
        ) {
          this.state.status = 'disconnected'
          log('warn', `WhatsApp refused the session (${statusCode}). Not reconnecting.`)
        } else {
          // Qualquer outro código (500, 503, 408, etc.) — reconectar com backoff exponencial.
          log('info', `Connection closed (${statusCode}). Scheduling reconnect with backoff.`)
          this.state.status = 'connecting'
          this.state.sock = null
          this.ev = null
          this.scheduleReconnect()
        }
      }
    })

    // messages.upsert: mensagens recebidas
    sock.ev.on('messages.upsert', async (event) => {
      if (event.type !== 'notify') return
      for (const message of event.messages) {
        try {
          await this.handleIncomingMessage(message)
        } catch (error) {
          log('error', 'Failed to handle incoming message', error)
        }
      }
    })

    this.state.sock = sock
    this.state.status = 'disconnected'
    log('info', 'WhatsApp gateway initialized (not connected)')
  }

  /**
   * Conecta ao WhatsApp. Se houver credenciais salvas, conecta sem QR.
   * Caso contrário, o evento connection.update.emitirá qr.
   */
  async connect(): Promise<void> {
    if (!this.state.sock) {
      await this.initialize()
    }
    if (this.connecting) return
    this.connecting = true
    this.state.status = 'connecting'

    try {
      // Baileys conecta automaticamente ao criar o socket; chamar sock.connect()
      // em v7 destrói o socket e impede a geração do QR Code.
      this.connecting = false
    } catch (error) {
      this.connecting = false
      this.state.status = 'disconnected'
      log('error', 'Connect failed', error)
      throw error
    }
  }

  /**
   * Desconecta o socket e limpa o estado em memória.
   * Não apaga credenciais persistidas (permitem reconexão futura sem QR).
   */
  async disconnect(): Promise<void> {
    this.stopReconnectTimer()
    if (this.state.sock) {
      try {
        await this.state.sock.destroy()
      } catch {
        // ignore destroy errors
      }
      this.state.sock = null
    }
    this.ev = null
    this.state.status = 'disconnected'
    this.state.qrDataUrl = null
    this.state.phoneNumber = null
    log('info', 'Disconnected from WhatsApp')
  }

  /**
   * Logout completo: apaga credenciais persistidas e exige novo QR Code.
   */
  async logout(): Promise<void> {
    await this.disconnect()
    await this.clearPersistedCredentials()
    this.state.status = 'logged_out'
    log('info', 'Logged out. Credentials cleared.')
  }

  /**
   * Reinicia o gateway: desconecta e conecta novamente.
   */
  async restart(): Promise<void> {
    await this.disconnect()
    await this.initialize()
    await this.connect()
  }

  /**
   * Retorna o estado atual do gateway (sem expor credenciais).
   */
  getStatus() {
    return {
      status: this.state.status,
      phoneNumber: this.state.phoneNumber,
      qrDataUrl: this.state.qrDataUrl,
      lastDisconnectCode: this.state.lastDisconnectCode,
      lastDisconnectReason: this.state.lastDisconnectReason,
      restoredCreds: this.restoredCreds,
      credsCorrupted: this.credsCorrupted,
    }
  }

  /**
   * Retorna o socket para operações de envio (usado internamente).
   */
  getSocket(): WASocket | null {
    return this.state.sock
  }

  /**
   * Envia uma mensagem de texto via Baileys e persiste na tabela `messages`.
   *
   * Regras de segurança e integridade:
   * - Não aceita `account_id` do cliente; usa exclusivamente GATEWAY_ACCOUNT_ID.
   * - Bloqueia envio quando sessão não está conectada.
   * - Valida telefone do destinatário (E.164 com +).
   * - Valida que a conversa pertence à conta configurada.
   * - Impede duplicidade: verifica mensagem recente (agente, mesmo texto,
   *   mesma conversa, últimos 5 min) antes de enviar.
   * - Atualiza status da mensagem (sending → sent/failed) conforme retorno do Baileys.
   * - Timeout de 30s no envio; falhas são registradas sem expor credenciais.
   */
  async sendMessage(
    to: string,
    text: string,
  ): Promise<{
    ok: boolean
    messageId: string | null
    conversationId: string | null
    contactId: string | null
    status: 'sent' | 'failed' | 'sending'
    error?: string
  }> {
    // 1. Sessão deve estar conectada
    if (this.state.status !== 'connected' || !this.state.sock) {
      return {
        ok: false,
        messageId: null,
        conversationId: null,
        contactId: null,
        status: 'failed',
        error: 'Sessão não conectada',
      }
    }

    // 2. Validar telefone do destinatário (E.164 com +)
    const jid = this.normalizeToJid(to)
    if (!jid) {
      return {
        ok: false,
        messageId: null,
        conversationId: null,
        contactId: null,
        status: 'failed',
        error: 'Telefone inválido (use E.164, ex: +5511999999999)',
      }
    }

    // 3. Resolver owner da account (nunca vem do cliente)
    const ownerUserId = await this.resolveOwnerUserId()
    if (!ownerUserId) {
      return {
        ok: false,
        messageId: null,
        conversationId: null,
        contactId: null,
        status: 'failed',
        error: 'Não foi possível resolver a account',
      }
    }

    // 4. Localizar ou criar contato (escopo por account_id)
    const phoneDigits = jid.replace('@s.whatsapp.net', '')
    let contactId: string
    const { data: existingContact } = await this.db
      .from('contacts')
      .select('id')
      .eq('account_id', ACCOUNT_ID)
      .eq('phone_normalized', phoneDigits)
      .maybeSingle()

    if (existingContact) {
      contactId = existingContact.id
    } else {
      const { data: created, error: createErr } = await this.db
        .from('contacts')
        .insert({
          account_id: ACCOUNT_ID,
          user_id: ownerUserId,
          phone: phoneDigits,
          name: phoneDigits,
          wa_user_id: jid,
        })
        .select('id')
        .single()

      if (createErr || !created) {
        // Corrida concorrente: re-resolve
        if (isUniqueViolation(createErr)) {
          const { data: raced } = await this.db
            .from('contacts')
            .select('id')
            .eq('account_id', ACCOUNT_ID)
            .eq('phone_normalized', phoneDigits)
            .maybeSingle()
          if (raced) {
            contactId = raced.id
          } else {
            return this.failResult('Falha ao criar contato')
          }
        } else {
          return this.failResult('Falha ao criar contato')
        }
      } else {
        contactId = created.id
      }
    }

    // 5. Localizar ou criar conversa (única por account_id + contact_id)
    let conversationId: string
    const { data: convExisting } = await this.db
      .from('conversations')
      .select('id')
      .eq('account_id', ACCOUNT_ID)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (convExisting) {
      conversationId = convExisting.id
    } else {
      const { data: newConv, error: convErr } = await this.db
        .from('conversations')
        .insert({
          account_id: ACCOUNT_ID,
          user_id: ownerUserId,
          contact_id: contactId,
        })
        .select('id')
        .single()

      if (convErr || !newConv) {
        if (isUniqueViolation(convErr)) {
          const { data: raced } = await this.db
            .from('conversations')
            .select('id')
            .eq('account_id', ACCOUNT_ID)
            .eq('contact_id', contactId)
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle()
          if (raced) {
            conversationId = raced.id
          } else {
            return this.failResult('Falha ao criar conversa')
          }
        } else {
          return this.failResult('Falha ao criar conversa')
        }
      } else {
        conversationId = newConv.id
      }
    }

    // 6. Prevenção de duplicidade: mensagem recente do agente na mesma
    //    conversa com mesmo texto (últimos 5 minutos) → retorna existente.
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    const { data: recent } = await this.db
      .from('messages')
      .select('id, message_id, status')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'agent')
      .eq('content_text', text)
      .gte('created_at', fiveMinutesAgo)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (recent) {
      return {
        ok: recent.status !== 'failed',
        messageId: recent.message_id ?? null,
        conversationId,
        contactId,
        status: (recent.status as 'sent' | 'failed' | 'sending') ?? 'sending',
        error: recent.status === 'failed' ? 'Duplicata de envio falho anterior' : undefined,
      }
    }

    // 7. Inserir mensagem com status 'sending'
    const receivedAt = new Date().toISOString()
    const { data: inserted, error: insertErr } = await this.db
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        sender_id: null,
        content_type: 'text',
        content_text: text,
        media_url: null,
        message_id: null,
        status: 'sending',
        created_at: receivedAt,
      })
      .select('id')
      .single()

    if (insertErr || !inserted) {
      return this.failResult('Falha ao persistir mensagem')
    }

    const internalMessageId = inserted.id

    // 8. Enviar via Baileys com timeout (30s)
    try {
      const baileysResult = await this.withTimeout(
        this.state.sock.sendMessage(jid, { text }),
        30000,
      )

      const messageId = (baileysResult as { id?: string })?.id ?? null

      // Atualizar para 'sent'
      await this.db
        .from('messages')
        .update({
          status: 'sent',
          message_id: messageId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', internalMessageId)

      return {
        ok: true,
        messageId,
        conversationId,
        contactId,
        status: 'sent',
      }
    } catch (error: any) {
      // Falha de envio ou timeout: marcar como 'failed'
      const errorMessage = error?.message ?? 'Send failed'
      await this.db
        .from('messages')
        .update({
          status: 'failed',
          error_code: 'SEND_ERROR',
          error_title: errorMessage,
          error_details: String(error),
          updated_at: new Date().toISOString(),
        })
        .eq('id', internalMessageId)

      // Não expor credenciais/tokens no log de erro
      log('error', 'Falha ao enviar mensagem', {
        conversationId,
        contactId,
        error: errorMessage,
      })

      return {
        ok: false,
        messageId: null,
        conversationId,
        contactId,
        status: 'failed',
        error: errorMessage,
      }
    }
  }

  /**
   * Normaliza um telefone E.164 para o formato JID do Baileys.
   * Retorna null se inválido.
   */
  private normalizeToJid(to: string): string | null {
    if (!to || !to.startsWith('+')) return null
    const digits = to.slice(1).replace(/\D/g, '')
    if (!/^[1-9]\d{7,14}$/.test(digits)) return null
    return `${digits}@s.whatsapp.net`
  }

  private failResult(error: string) {
    return {
      ok: false,
      messageId: null,
      conversationId: null,
      contactId: null,
      status: 'failed' as const,
      error,
    }
  }

  /**
   * Executa uma promessa com timeout. Rejeita com Error se expirar.
   */
  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Send timeout')), ms)
    })
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  private scheduleReconnect(): void {
    this.stopReconnectTimer()
    // Circuit breaker: stop after 5 failed attempts to avoid infinite loops.
    if (this.reconnectAttempts >= 5) {
      this.state.status = 'disconnected'
      this.state.lastDisconnectReason = this.state.lastDisconnectReason || 'Max reconnect attempts reached'
      log('warn', 'Max reconnect attempts reached. Stopping auto-reconnect.')
      return
    }
    // Backoff exponencial com jitter: 2s, 4s, 8s... cap 60s + atÃ© 50% jitter.
    const exp = nextReconnectDelay(this.reconnectAttempts)
    const jitter = Math.floor(Math.random() * 2000 * 0.5)
    const delay = exp + jitter
    this.reconnectAttempts += 1
    log('info', `Scheduling reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`)
    this.state.reconnectTimer = setTimeout(async () => {
      this.state.reconnectTimer = null
      if (this.state.status === 'logged_out') return // nÃ£o reconectar se logged out
      try {
        await this.connect()
        this.reconnectAttempts = 0 // reset on success
      } catch (error) {
        log('error', 'Auto-reconnect failed', error)
        this.scheduleReconnect()
      }
    }, delay)
  }

  private stopReconnectTimer(): void {
    if (this.state.reconnectTimer) {
      clearTimeout(this.state.reconnectTimer)
      this.state.reconnectTimer = null
    }
  }

  private async clearPersistedCredentials(): Promise<void> {
    if (!this.store) return
    try {
      // Limpa creds E keys (store.clearAll), evitando keys órfãs/incompatíveis.
      await this.store.clearAll()
    } catch (error) {
      log('error', 'Failed to clear persisted credentials', error)
    }
  }

  private async resolveOwnerUserId(): Promise<string | null> {
    if (this.ownerUserId) return this.ownerUserId
    const { data, error } = await this.db
      .from('accounts')
      .select('owner_user_id')
      .eq('id', ACCOUNT_ID)
      .maybeSingle()
    if (error || !data) {
      log('error', 'Não foi possível resolver o owner da account', {
        accountId: ACCOUNT_ID,
        error,
      })
      return null
    }
    this.ownerUserId = data.owner_user_id
    return this.ownerUserId
  }

  private async handleIncomingMessage(message: any): Promise<void> {
    const { isPnUser, isLidUser } = await import('baileys')

    // Só mensagens recebidas (nunca próprias), conversas individuais e não-reações.
    if (message?.key?.fromMe) return
    const remoteJid = message.key?.remoteJid
    const isDirectChat = !!remoteJid && (isPnUser(remoteJid) || isLidUser(remoteJid))
    if (!isDirectChat) return
    if (message?.message?.reaction) return

    const ownerUserId = await this.resolveOwnerUserId()
    if (!ownerUserId) return

    try {
      const result = await processIncomingMessage(
        this.db,
        ACCOUNT_ID,
        ownerUserId,
        message
      )
      if ('skipped' in result) return
      log('info', `Mensagem recebida persistida: conversation=${result.conversationId} contact=${result.contactId} new=${result.isNew} msg=${result.messageId}`)
    } catch (error) {
      // Nunca derruba o socket por falha no processamento de uma mensagem.
      log('error', 'Falha ao processar mensagem recebida', error)
    }
  }
}

export const gateway = new WhatsAppGateway()
