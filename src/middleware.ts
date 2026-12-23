import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname

  // Skip middleware entirely for public/static/webhook/baileys routes.
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/api/whatsapp/webhook') ||
    pathname.startsWith('/api/whatsapp-baileys') ||
    pathname === '/favicon.ico' ||
    pathname.match(/\.(svg|png|jpg|jpeg|gif|webp|ico|css|js)$/)
  ) {
    return NextResponse.next()
  }

  const protectedPaths = ['/dashboard', '/inbox', '/contacts', '/pipelines', '/broadcasts', '/automations', '/flows', '/agents', '/notifications', '/settings']
  const isProtected = protectedPaths.some((p) => pathname.startsWith(p))
  const isAuthPage = pathname === '/login' || pathname === '/signup' || pathname === '/forgot-password'
  const isProtectedApi = pathname.startsWith('/api/whatsapp/') && !pathname.includes('/webhook')

  if (!isProtected && !isAuthPage && !isProtectedApi) {
    return NextResponse.next()
  }

  // Capture auth-cookie presence BEFORE getUser() may mutate request cookies
  // via setAll() (refresh rotation).
  const hasAuthCookie = request.cookies.getAll().some((c) =>
    c.name.startsWith('sb-') && c.name.includes('auth-token')
  )

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Guard against edge function timeout: if getUser() doesn't resolve within
  // 2s, pass through without redirecting (page-level auth handles it).
  let user: { id: string } | null = null
  try {
    const result = await Promise.race([
      supabase.auth.getUser(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ])
    if (result && 'data' in result) {
      user = result.data.user as { id: string } | null
    }
  } catch {
    user = null
  }

  const withRefreshedCookies = <T extends NextResponse>(response: T): T => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie)
    })
    return response
  }

  // On timeout (user === null but we couldn't confirm), pass through to avoid
  // redirect loops and edge timeouts. Only redirect when we positively know.
  if (user === null && (isProtected || isProtectedApi)) {
    // We can't distinguish timeout from logged-out here; to avoid loops,
    // only redirect if there is no auth cookie at all.
    if (!hasAuthCookie) {
      const url = request.nextUrl.clone()
      url.pathname = '/login'
      return withRefreshedCookies(NextResponse.redirect(url))
    }
    // Has cookie but getUser failed/timed out: pass through, let page handle.
    return supabaseResponse
  }

  if (user && isAuthPage) {
    const url = request.nextUrl.clone()
    const inviteToken = request.nextUrl.searchParams.get('invite')
    if (inviteToken && (pathname === '/login' || pathname === '/signup')) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`
      url.search = ''
    } else {
      url.pathname = '/dashboard'
      url.search = ''
    }
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  if (!user && isProtectedApi) {
    return withRefreshedCookies(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    )
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}