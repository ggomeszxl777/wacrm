# WhatsApp Gateway (Baileys) — Checklist Operacional

## 1. Instalação do gateway

### Requisitos
- Node.js >= 20 (recomendado v24.x)
- npm (ou pnpm/yarn)
- Acesso a um projeto Supabase (staging ou produção)
- Acesso à internet para baixar dependências e conectar ao WhatsApp

### Passos
1. Copie o diretório `whatsapp-gateway` para o servidor de hospedagem (não é serverless; deve rodar como serviço persistente).
2. Instale dependências:
   ```sh
   npm install
   ```
3. Crie o arquivo `.env` a partir do exemplo (não existe `.env.example` ainda — criar manualmente):
   ```sh
   GATEWAY_ACCOUNT_ID=<uuid-da-account-no-Supabase>
   SUPABASE_URL=https://<projeto>.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=<chave-service-role>
   GATEWAY_AUTH_TOKEN=<token-para-proteger-endpoints-do-gateway>
   ENCRYPTION_KEY=<64-caracteres-hexadecimais>
   PORT=8080
   ```
   - `ENCRYPTION_KEY`: gere com `openssl rand -hex 32` (64 chars hex).
   - `GATEWAY_AUTH_TOKEN`: token arbitrário para autenticar requisições do CRM ao gateway.
   - Nunca suba este arquivo ao git.

4. Compile o TypeScript:
   ```sh
   npm run build
   ```

5. Inicie o gateway (deve permanecer rodando):
   ```sh
   npm start
   ```
   Ou como serviço do sistema (systemd, PM2, etc.).

---

## 2. Configuração do CRM (wacrm-main)

### Variáveis de ambiente (`.env.local` — desenvolvimento apenas)
```
GATEWAY_URL=http://localhost:8080
```
Não alterar variáveis de produção na Vercel sem autorização.

### Migrações Supabase
A migração `083_whatsapp_qr_session.sql` (tabelas `whatsapp_sessions` e `whatsapp_session_store`) deve ser aplicada no Supabase antes de usar o gateway. Não aplicar em produção sem autorização explícita.

### Integração oficial da Meta
O webhook existente em `src/app/api/whatsapp/webhook/route.ts` NÃO foi modificado. A integração oficial da Meta permanece intacta. O gateway Baileys opera em paralelo, por número separado.

---

## 3. Primeira conexão real (QR Code)

1. Certifique-se de que o gateway está rodando (`npm start` ou serviço ativo).
2. Abra o CRM no navegador e vá para a caixa de entrada (inbox).
3. O componente `<WhatsAppConnectionStatus />` exibe o status do gateway.
4. Clique em "Conectar" — o gateway gera um QR Code.
5. Escaneie o QR Code com o WhatsApp (Acessórios > Aparelhos vinculados > Vincular aparelho).
6. Após a leitura, o status muda para "conectado" e o QR some.
7. O número do WhatsApp aparece no status banner.

### Fluxo de reconexão
- Se o gateway já tem credenciais salvas, conecta sem QR (restauração automática).
- Se as credenciais forem corrompidas ou revogadas (logout do WhatsApp), novo QR é necessário.
- Desconexões temporárias (503 etc.) disparam reconexão com backoff exponencial (2s → 60s).

---

## 4. Envio de mensagens

O CRM expõe rotas proxy para o gateway:
- `POST /api/whatsapp-baileys/send` — envia mensagem de texto
- `GET /api/whatsapp-baileys/status` — status da conexão
- `GET /api/whatsapp-baileys/qr` — QR Code (quando disponível)
- `POST /api/whatsapp-baileys/connect` — conecta
- `POST /api/whatsapp-baileys/disconnect` — desconecta
- `POST /api/whatsapp-baileys/logout` — logout completo (apaga credenciais)
- `POST /api/whatsapp-baileys/restart` — reinicia

### Exemplo de envio
```sh
curl -X POST http://localhost:3000/api/whatsapp-baileys/send \
  -H "Content-Type: application/json" \
  -d '{"to": "+5511999999999", "text": "Olá"}'
```

O telefone deve estar no formato E.164 (com `+`).

---

## 5. Segurança

- `GATEWAY_ACCOUNT_ID` vem apenas do ambiente do servidor (nunca do cliente).
- Credenciais do Baileys (creds + keys) são salvas criptografadas (AES-256-GCM) no Supabase.
- Chave de criptografia (`ENCRYPTION_KEY`) nunca é exposta ao frontend nem aos logs.
- O serviço role do Supabase é usado apenas no servidor do gateway.
- Tokens/chaves nunca aparecem nos logs do gateway (apenas IDs de conversa/contato em caso de erro).

---

## 6. Solução de problemas

| Sintoma | Causa provável | Ação |
|---------|---------------|------|
| Gateway não inicia | Variáveis de env ausentes | Verificar `.env` |
| QR Code não aparece | Sem credenciais salvas; aguardar evento `connection.update.qr` | Clicar em "Conectar" no CRM |
| Status permanece "connecting" | Falha de rede ou WhatsApp bloqueado | Verificar logs do gateway; aguardar backoff |
| "Sessão não conectada" ao enviar | Gateway desconectado | Conectar via QR ou aguardar restauração |
| Mensagem não entregue | Telefone inválido (sem `+`) | Usar formato E.164: `+5511999999999` |
| Credenciais corrompidas | Blob de creds danificado no banco | Logout e re-pair via QR Code |

### Logs
O gateway usa `pino` com `pino-pretty`. Logs exibem eventos de conexão, QR, envio/falha de mensagens, mas NÃO expõem credenciais nem tokens.

---

## 7. Escopo e limitações

- **Um número por gateway**: escopo de 1 conta, 1 número. Não dá suporte a múltiplos números simultâneos.
- **Não é serverless**: deve rodar como serviço persistente (não deployar na Vercel).
- **Uso próprio**: destinado ao uso próprio da conta configurada.
- **Integração Meta oficial**: mantida separada, sem alterações ao webhook existente.

---

## 8. Comandos úteis

```sh
# Gateway
npm install          # instalar dependências
npm run build        # compilar TypeScript
npm start            # iniciar servidor
npm run dev          # iniciar com watch (desenvolvimento)
npm run test         # rodar testes (vitest)
npm run typecheck    # verificação de tipos (tsc --noEmit)
npm run lint         # lint (eslint)

# CRM
npm run build        # build de produção (Next.js)
npm run typecheck    # verificação de tipos
```
