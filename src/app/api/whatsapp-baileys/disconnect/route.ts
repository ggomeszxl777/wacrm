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

export async function POST() {
  try {
    await requireRole('agent')
  } catch (err) {
    return toErrorResponse(err)
  }
  return proxyToGateway('/disconnect', { method: 'POST' })
}
