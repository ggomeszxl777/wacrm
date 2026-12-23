import 'server-only';
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'

const GATEWAY_URL = process.env.GATEWAY_URL
const GATEWAY_AUTH_TOKEN = process.env.GATEWAY_AUTH_TOKEN

function gatewayHeaders(): HeadersInit {
  const headers: HeadersInit = { 'Content-Type': 'application/json' }
  if (GATEWAY_AUTH_TOKEN) {
    headers['Authorization'] = `Bearer ${GATEWAY_AUTH_TOKEN}`
  }
  return headers
}

async function proxyToGateway(path: string, init?: RequestInit) {
  if (!GATEWAY_URL) {
    return NextResponse.json(
      { error: 'Gateway não configurado' },
      { status: 503 },
    )
  }
  const res = await fetch(`${GATEWAY_URL}${path}`, {
    ...init,
    headers: { ...gatewayHeaders(), ...(init?.headers ?? {}) },
    cache: 'no-store',
  })
  const body = await res.text()
  return new NextResponse(body, {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json' },
  })
}

/**
 * POST /api/whatsapp-baileys/send
 *
 * Proxy do envio via gateway Baileys. O corpo exige `conversation_id` (para
 * resolver o telefone do contato) e `text`. O gateway persiste contato,
 * conversa e mensagem com idempotência, e retorna o resultado.
 *
 * Mantido separado de /api/whatsapp/send (Meta) para não misturar os dois
 * métodos de conexão, conforme requisito da Fase 6.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json()
    const { conversation_id: conversationId, text } = body

    if (!conversationId || typeof text !== 'string' || !text.trim()) {
      return NextResponse.json(
        { error: 'conversation_id e text são obrigatórios' },
        { status: 400 },
      )
    }

    // Resolve o telefone do contato a partir da conversa, verificando
    // isolamento por account_id (o usuário só pode enviar para contatos
    // da própria conta).
    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('id, contact_id, account_id')
      .eq('id', conversationId)
      .maybeSingle()

    if (convError || !conversation) {
      return NextResponse.json(
        { error: 'Conversa não encontrada' },
        { status: 404 },
      )
    }

    if (conversation.account_id !== accountId) {
      return NextResponse.json(
        { error: 'Conversa pertencente a outra conta' },
        { status: 403 },
      )
    }

    const { data: contact } = await supabase
      .from('contacts')
      .select('phone, phone_normalized, wa_user_id')
      .eq('id', conversation.contact_id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (!contact) {
      return NextResponse.json(
        { error: 'Contato não encontrado' },
        { status: 404 },
      )
    }

    // O telefone do contato já está em formato E.164 (com +) ou apenas dígitos
    // (phone_normalized é uma coluna gerada: apenas dígitos). O gateway
    // exige o prefixo '+' para normalizar para JID.
    const raw = contact.phone_normalized || contact.phone || contact.wa_user_id || ''
    const digits = raw.replace(/\D/g, '')
    const to = digits ? `+${digits}` : ''
    if (!to) {
      return NextResponse.json(
        { error: 'Contato sem telefone válido' },
        { status: 400 },
      )
    }

    return proxyToGateway('/send', {
      method: 'POST',
      body: JSON.stringify({ to, text }),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
