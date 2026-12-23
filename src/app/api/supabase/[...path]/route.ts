import { NextResponse, type NextRequest } from 'next/server'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context.params)
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context.params)
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context.params)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context.params)
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context.params)
}

async function proxy(
  request: NextRequest,
  pathParams: Promise<{ path: string[] }>,
): Promise<NextResponse> {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return NextResponse.json(
      { error: 'Supabase not configured' },
      { status: 500 },
    )
  }

  const { path } = await pathParams

  // Forward path directly to Supabase base URL (path already includes rest/v1, auth/v1, etc.)
  const target = `${SUPABASE_URL}/${path.join('/')}`
  const url = new URL(target)

  // Preserve query string
  const { searchParams } = new URL(request.url)
  searchParams.forEach((value, key) => {
    url.searchParams.set(key, value)
  })

  const body = request.body ? await request.arrayBuffer() : null

  const headers: Record<string, string> = {}
  const auth = request.headers.get('authorization')
  if (auth) {
    headers['Authorization'] = auth
  }
  headers['apikey'] = SUPABASE_ANON_KEY
  headers['Content-Type'] = request.headers.get('content-type') || 'application/json'
  headers['Prefer'] = request.headers.get('prefer') || 'return=representation'

  const res = await fetch(url.toString(), {
    method: request.method,
    headers,
    body: body ? new Uint8Array(body) : undefined,
  })

  const responseBody = await res.arrayBuffer()

  return new NextResponse(responseBody, {
    status: res.status,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Content-Type': res.headers.get('content-type') || 'application/json',
    },
  })
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    },
  })
}