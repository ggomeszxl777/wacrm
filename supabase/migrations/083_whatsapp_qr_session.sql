-- ============================================================
-- 083_whatsapp_qr_session.sql
--
-- Tabelas para suporte ao WhatsApp Gateway por QR Code (Baileys).
--
--   1. whatsapp_sessions — estado da sessão Baileys (1 sessão por conta).
--      Status: disconnected, connecting, qr_ready, connected, logged_out.
--      O QR Code (data URL) é armazenado temporariamente para exibição no CRM.
--
--   2. whatsapp_session_store — chave-valor para o auth state do Baileys
--      (creds e SignalKeyStore). Valores criptografados com AES-256-GCM
--      usando a mesma ENCRYPTION_KEY do CRM.
--
-- Idempotente — safe to re-run.
--
-- NOTA: Esta migration NÃO deve ser aplicada remotamente sem autorização
-- explícita do responsável pelo projeto.
-- ============================================================

-- ============================================================
-- 1. whatsapp_sessions
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'connecting', 'qr_ready', 'connected', 'logged_out')),
  qr_code TEXT,
  phone_number TEXT,
  connected_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_account
  ON public.whatsapp_sessions(account_id);

ALTER TABLE public.whatsapp_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_sessions_select ON public.whatsapp_sessions;
CREATE POLICY whatsapp_sessions_select ON public.whatsapp_sessions
  FOR SELECT
  TO authenticated
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS whatsapp_sessions_write ON public.whatsapp_sessions;
CREATE POLICY whatsapp_sessions_write ON public.whatsapp_sessions
  FOR ALL
  TO authenticated
  USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

-- Trigger para atualizar updated_at automaticamente
DROP TRIGGER IF EXISTS update_whatsapp_sessions_updated_at ON public.whatsapp_sessions;
CREATE TRIGGER update_whatsapp_sessions_updated_at
  BEFORE UPDATE ON public.whatsapp_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================
-- 2. whatsapp_session_store (auth state do Baileys: creds + keys)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_session_store (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,              -- 'creds', 'pre-key', 'session', 'identity-key', etc.
  id TEXT NOT NULL,                -- chave dentro do tipo
  value TEXT NOT NULL,             -- JSON criptografado (AES-256-GCM)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, type, id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_session_store_account_type
  ON public.whatsapp_session_store(account_id, type);

ALTER TABLE public.whatsapp_session_store ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_session_store_select ON public.whatsapp_session_store;
CREATE POLICY whatsapp_session_store_select ON public.whatsapp_session_store
  FOR SELECT
  TO authenticated
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS whatsapp_session_store_write ON public.whatsapp_session_store;
CREATE POLICY whatsapp_session_store_write ON public.whatsapp_session_store
  FOR ALL
  TO authenticated
  USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP TRIGGER IF EXISTS update_whatsapp_session_store_updated_at ON public.whatsapp_session_store;
CREATE TRIGGER update_whatsapp_session_store_updated_at
  BEFORE UPDATE ON public.whatsapp_session_store
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================
-- 3. Idempotência de mensagens (restrição única)
--
-- A migração 037 já criou o índice único idx_messages_conversation_message_id
-- em (conversation_id, message_id). Mensagens do Baileys usam o mesmo
-- campo message_id, portanto a restrição única existente já cobre a
-- idempotência para mensagens recebidas e enviadas via gateway Baileys.
-- Nenhuma alteração adicional é necessária nesta migration.
-- ============================================================

-- Revogar acesso direto de clientes autenticados à tabela de store (apenas admin)
REVOKE ALL ON TABLE public.whatsapp_session_store FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.whatsapp_session_store TO authenticated;

REVOKE ALL ON TABLE public.whatsapp_sessions FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.whatsapp_sessions TO authenticated;
