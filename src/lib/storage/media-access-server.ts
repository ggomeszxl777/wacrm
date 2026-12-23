import 'server-only'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import type { MediaAccessDeps } from './media-access'

export const adminMediaAccessDeps: MediaAccessDeps = {
  async accountIdForUser(userId) {
    const { data, error } = await supabaseAdmin()
      .from('profiles')
      .select('account_id')
      .eq('user_id', userId)
      .maybeSingle()
    if (error || !data?.account_id) return null
    return data.account_id as string
  },
  async signObject(bucket, path, ttlSeconds) {
    const { data, error } = await supabaseAdmin()
      .storage.from(bucket)
      .createSignedUrl(path, ttlSeconds)
    if (error || !data?.signedUrl) return null
    return data.signedUrl
  },
  now: () => Date.now(),
}