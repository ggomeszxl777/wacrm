import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  // Use our own API proxy as the Supabase base URL to avoid CORS blocks
  // when the app is served from a different origin (e.g. Netlify).
  // The proxy forwards to the real Supabase and adds CORS headers.
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_PROXY_URL ??
    (typeof window !== 'undefined'
      ? `${window.location.origin}/api/supabase`
      : '')

  browserClient = createBrowserClient(
    supabaseUrl,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!
  )

  return browserClient
}