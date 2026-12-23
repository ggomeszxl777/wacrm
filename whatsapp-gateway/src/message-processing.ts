import type { SupabaseClient } from '@supabase/supabase-js'

export interface ProcessedMessage {
  conversationId: string
  contactId: string
  /** True if this message row was genuinely inserted (not a replay). */
  isNew: boolean
  messageId: string | null
}

/**
 * Resultado quando a mensagem é ignorada (própria, reação, não individual,
 * ou sem JID/telefone utilizável).
 */
export type ProcessResult = ProcessedMessage | { skipped: true }

const ALLOWED_CONTENT_TYPES = new Set([
  'text',
  'image',
  'document',
  'audio',
  'video',
  'location',
  'template',
  'interactive',
])

/**
 * Extrai o telefone (apenas dígitos) de um remoteJid do Baileys.
 *
 * Aceita exclusivamente JIDs individuais válidos `@s.whatsapp.net`.
 * Rejeita sufixos desconhecidos, LID (`@lid.*`), grupos (`@g.us`) e
 * identificadores inválidos, evitando a criação de contatos com
 * "telefone falso" a partir de identificadores LID não resolvidos.
 *
 * Exemplo: "5511999999999@s.whatsapp.net" → "5511999999999".
 * Mesma regra de normalização do CRM (digits-only), compatível com a
 * coluna gerada `contacts.phone_normalized`.
 */
const WHATSAPP_INDIVIDUAL_SUFFIX = '@s.whatsapp.net'

export function extractPhone(remoteJid: string | undefined): string | null {
  if (!remoteJid) return null
  if (!remoteJid.endsWith(WHATSAPP_INDIVIDUAL_SUFFIX)) return null
  const digits = remoteJid.replace(WHATSAPP_INDIVIDUAL_SUFFIX, '').replace(/\D/g, '')
  return digits || null
}

/**
 * Classifica o conteúdo de uma mensagem Baileys sem corromper mídia.
 * - Texto: conteúdo vai para content_text, content_type='text'.
 * - Mídia (imagem/áudio/vídeo/documento/localização): legenda (caption) ou
 *   NULL em content_text, media_url=NULL, content_type correspondente.
 *   Nunca coloca bytes ou metadados de mídia em content_text.
 * - Reação/desconhecido: content_type='text', content_text=NULL (chamador
 *   deve pular reações antes de persistir).
 */
export function classifyContent(message: any): {
  contentType: string
  contentText: string | null
  mediaUrl: string | null
} {
  const m = message?.message ?? {}

  if (m.conversation) {
    return { contentType: 'text', contentText: m.conversation, mediaUrl: null }
  }
  if (m.extendedTextMessage) {
    return {
      contentType: 'text',
      contentText: m.extendedTextMessage.text ?? null,
      mediaUrl: null,
    }
  }
  if (m.imageMessage) {
    return { contentType: 'image', contentText: m.imageMessage.caption ?? null, mediaUrl: null }
  }
  if (m.documentMessage) {
    return {
      contentType: 'document',
      contentText:
        m.documentMessage.caption ?? m.documentMessage.fileName ?? null,
      mediaUrl: null,
    }
  }
  if (m.audioMessage) return { contentType: 'audio', contentText: null, mediaUrl: null }
  if (m.videoMessage) {
    return { contentType: 'video', contentText: m.videoMessage.caption ?? null, mediaUrl: null }
  }
  if (m.locationMessage) return { contentType: 'location', contentText: null, mediaUrl: null }

  // Qualquer outro tipo (template, interactive, unsupported, etc.) → texto
  // fallback sem content_text, para não corromper nada.
  return { contentType: 'text', contentText: null, mediaUrl: null }
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | undefined
  if (!e) return false
  if (e.code === '23505') return true
  return /unique/i.test(String(e.message ?? ''))
}

export { isUniqueViolation }

/**
 * Processa uma mensagem recebida (evento `messages.upsert` do Baileys).
 *
 * Fluxo:
 *   1. Descarta mensagens próprias, reações e não-individuais.
 *   2. Normaliza o telefone do remetente (remoteJid → dígitos).
 *   3. Localiza ou cria o contato (único por account_id + phone_normalized).
 *   4. Localiza ou cria a conversa (única por account_id + contact_id).
 *   5. Insere a mensagem de forma idempotente por
 *      (conversation_id, message_id) — índice único da migration 037.
 *      Replays retornam `isNew: false` e NÃO disparam o bump.
 *   6. Para mensagens novas, chama `bump_conversation_on_inbound` (RPC da
 *      migration 037): incrementa unread_count atômicamente e atualiza
 *      last_message_text / last_message_at em um único UPDATE.
 *
 * Tenant: `accountId` vem exclusivamente do gateway (variável de ambiente),
 * nunca do cliente. Não modifica a integração oficial da Meta.
 */
export async function processIncomingMessage(
  db: SupabaseClient,
  accountId: string,
  ownerUserId: string,
  message: any
): Promise<ProcessResult> {
  // Nunca processar mensagem enviada por este próprio gateway.
  if (message?.key?.fromMe) return { skipped: true }
  // Reações não são mensagens de conversa.
  if (message?.message?.reaction) return { skipped: true }

  const remoteJid = message.key?.remoteJid
  const remoteJidAlt = message.key?.remoteJidAlt

  // Resolução de LID: mensagens de dispositivos vinculados chegam com
  // remoteJid no formato @lid.* e, quando disponível, o JID real do
  // usuário em remoteJidAlt. Usamos remoteJidAlt para associar a
  // mensagem ao mesmo contato do número principal.
  let resolvedJid = remoteJid
  if (remoteJid && remoteJid.endsWith('@lid.whatsapp.net')) {
    resolvedJid = remoteJidAlt
  }

  // Só prosseguimos para JIDs individuais válidos @s.whatsapp.net.
  // Grupos (@g.us), LID não resolvido e identificadores inválidos são
  // ignorados com segurança.
  if (!resolvedJid || !resolvedJid.endsWith(WHATSAPP_INDIVIDUAL_SUFFIX)) {
    return { skipped: true }
  }

  const phone = extractPhone(resolvedJid)
  if (!phone) return { skipped: true }

  // ---- contato -------------------------------------------------
  let contactId: string

  const { data: existingContact } = await db
    .from('contacts')
    .select('id')
    .eq('account_id', accountId)
    .eq('phone_normalized', phone)
    .maybeSingle()

  if (existingContact) {
    contactId = existingContact.id
  } else {
    const { data: created, error: createErr } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: ownerUserId,
        phone,
        name: message.pushName ?? phone,
        wa_user_id: resolvedJid,
      })
      .select('id')
      .single()

    if (createErr) {
      if (isUniqueViolation(createErr)) {
        // Corrida contra outra criação concorrente: re-resolve o vencedor.
        const { data: raced } = await db
          .from('contacts')
          .select('id')
          .eq('account_id', accountId)
          .eq('phone_normalized', phone)
          .maybeSingle()
        if (raced) {
          contactId = raced.id
        } else {
          throw new Error('Failed to create contact')
        }
      } else {
        throw createErr
      }
    } else {
      contactId = created.id
    }
  }

  // ---- conversa ------------------------------------------------
  // Uma conversa por (account_id, contact_id) — índice único (migration 036).
  // order + limit(1) em vez de .maybeSingle() para não falhar se houver
  // duplicatas anteriores ao índice (resolvemos ao mais antigo).
  const { data: convExisting } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  let conversationId: string
  if (convExisting) {
    conversationId = convExisting.id
  } else {
    const { data: newConv, error: convErr } = await db
      .from('conversations')
      .insert({
        account_id: accountId,
        user_id: ownerUserId,
        contact_id: contactId,
      })
      .select('id')
      .single()

    if (convErr) {
      if (isUniqueViolation(convErr)) {
        const { data: raced } = await db
          .from('conversations')
          .select('id')
          .eq('account_id', accountId)
          .eq('contact_id', contactId)
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle()
        if (raced) {
          conversationId = raced.id
        } else {
          throw new Error('Failed to create conversation')
        }
      } else {
        throw convErr
      }
    } else {
      conversationId = newConv.id
    }
  }

  // ---- mensagem ------------------------------------------------
  const { contentType, contentText, mediaUrl } = classifyContent(message)
  const messageId = message.key?.id ?? null
  const receivedAt = message.timestamp
    ? new Date(Number(message.timestamp) * 1000).toISOString()
    : new Date().toISOString()

  const { data: inserted, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'customer',
      sender_id: null,
      content_type:
        ALLOWED_CONTENT_TYPES.has(contentType) ? contentType : 'text',
      content_text: contentText,
      media_url: mediaUrl,
      message_id: messageId,
      status: 'delivered',
      created_at: receivedAt,
    })
    .select('id')
    .maybeSingle()

  if (msgError) throw msgError

  const isNew = !!inserted
  if (!isNew) {
    // Replay (reconexão / evento duplicado): índice único rejeitou e
    // ignoreDuplicates devolve vazio. Não duplicar, não re-bump.
    return { conversationId, contactId, isNew: false, messageId }
  }

  // Bump atômico: unread_count + 1, last_message_text, last_message_at = NOW().
  const { error: convError } = await db.rpc('bump_conversation_on_inbound', {
    p_conversation_id: conversationId,
    p_last_message_text: contentText ?? `[${contentType}]`,
  })
  if (convError) {
    // Não derruba o processamento da mensagem por erro na conversa; registra.
    console.error('[message-processing] conversation bump error:', convError)
  }

  return { conversationId, contactId, isNew: true, messageId }
}
