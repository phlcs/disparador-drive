# Arquitetura do Sistema

Documentação técnica da arquitetura do MVP Disparador WhatsApp.

## 🎯 Visão Geral

Sistema de disparo em massa de mensagens WhatsApp com arquitetura multi-tenant, processamento assíncrono via fila de trabalho, priorização inteligente de leads para infoprodutos (intenção, engajamento, recência), onboarding de clientes via Embedded Signup e integração com Meta WhatsApp Business API e Cloudinary.

**Stack Tecnológico:**
- **Backend:** Node.js + Express.js
- **Banco de Dados:** PostgreSQL (produção) / SQLite (desenvolvimento)
- **Fila de Trabalho:** Sistema customizado baseado em banco de dados
- **Integrações:** Meta WhatsApp Business API, Cloudinary
- **Autenticação:** Token-based sessions (Bearer tokens)

## 🔐 Sistema de Autenticação

### Arquitetura de Sessões

O sistema utiliza autenticação baseada em tokens Bearer armazenados em memória.

**Fluxo de Autenticação:**

```
1. POST /login { username, password }
   ↓
2. Validação contra variáveis de ambiente:
   - ADMIN_USERNAME
   - ADMIN_PASSWORD
   ↓
3. Geração de token seguro:
   - crypto.randomBytes(32).toString('hex')
   - Validade: 24 horas
   ↓
4. Armazenamento em Map (memória):
   - activeSessions.set(token, { username, createdAt, expiresAt })
   ↓
5. Retorno ao cliente:
   - { token, expiresAt, username }
```

**Uso do Token:**

```http
Authorization: Bearer <token_gerado_no_login>
```

**Middleware de Proteção:**

Todas as rotas são protegidas exceto:
- `/` (página inicial)
- `/login` e `/login.html`
- `/health` (health check)
- `/webhook` (recebe eventos da Meta)
- `/signup.html` (servido por express.static, antes do middleware)
- `/api/embedded-signup/config` (config pública do Embedded Signup)
- `/api/embedded-signup` (processar signup de clientes)

### Credenciais Multi-tenant

Cada cliente pode ter suas próprias credenciais WhatsApp:

**Ordem de precedência:**
1. Token do cliente (`clientes.token`)
2. Token padrão (`process.env.WHATSAPP_TOKEN`)

```javascript
const token = credenciaisCliente?.token || process.env.WHATSAPP_TOKEN;
const phoneId = credenciaisCliente?.phoneId || process.env.WHATSAPP_PHONE_ID;
```

## 🗄️ Estrutura do Banco de Dados

### Tabelas Principais

#### `clientes`

Armazena informações dos clientes/franquias que usam o sistema.

```sql
CREATE TABLE clientes (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  phone_number_id TEXT NOT NULL,
  waba_id TEXT,                      -- WhatsApp Business Account ID (via Embedded Signup)
  token TEXT,
  email TEXT,
  observacoes TEXT,
  contato_loja TEXT NOT NULL,        -- Para enviar em tréplica
  ativo INTEGER DEFAULT 1,
  data_criacao TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

**Campos principais:**
- `phone_number_id`: ID do número WhatsApp Business na Meta
- `waba_id`: ID da conta WhatsApp Business na Meta (preenchido via Embedded Signup)
- `token`: Token específico do cliente (System User Token via Embedded Signup, ou manual)
- `contato_loja`: WhatsApp da loja (obrigatório para tréplica)
- `ativo`: Soft delete (0 = desativado, 1 = ativo)

#### `campanhas`

Histórico de todas as campanhas disparadas.

```sql
CREATE TABLE campanhas (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  cliente TEXT,
  cliente_id INTEGER,
  template TEXT,
  data_criacao TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  total_mensagens INTEGER DEFAULT 0,
  enviados INTEGER DEFAULT 0,
  erros INTEGER DEFAULT 0,
  respondidos INTEGER DEFAULT 0,
  higienizados INTEGER DEFAULT 0,    -- Removidos por opt-out
  status TEXT DEFAULT 'em_andamento',
  FOREIGN KEY (cliente_id) REFERENCES clientes(id)
);
```

**Status possíveis:**
- `em_andamento`: Processando mensagens
- `concluida`: Todas as mensagens foram processadas

#### `mensagens`

Cada mensagem individual enviada.

```sql
CREATE TABLE mensagens (
  id SERIAL PRIMARY KEY,
  campanha_id INTEGER NOT NULL,
  nome_cliente TEXT,
  telefone TEXT NOT NULL,
  mensagem_enviada TEXT,
  status TEXT,
  data_envio TIMESTAMP,
  data_resposta TIMESTAMP,
  resposta_cliente TEXT,
  resposta_automatica_enviada INTEGER DEFAULT 0,
  data_resposta_automatica TIMESTAMP,
  contato_loja TEXT,
  erro_descricao TEXT,
  FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
);

CREATE INDEX idx_mensagens_campanha ON mensagens(campanha_id);
CREATE INDEX idx_mensagens_status ON mensagens(status, data_envio);
CREATE INDEX idx_mensagens_telefone ON mensagens(telefone);
```

**Estados possíveis:**
- `enviado`: Mensagem enviada com sucesso
- `erro`: Falha no envio
- `respondeu`: Cliente respondeu
- `higienizado`: Removido por opt-out

#### `webhook_logs`

Logs de todos os webhooks recebidos da Meta (auditoria).

```sql
CREATE TABLE webhook_logs (
  id SERIAL PRIMARY KEY,
  payload TEXT NOT NULL,
  data_recebimento TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processado INTEGER DEFAULT 0
);
```

#### `opt_outs`

Controle de clientes que solicitaram descadastro.

```sql
CREATE TABLE opt_outs (
  id SERIAL PRIMARY KEY,
  telefone TEXT NOT NULL,
  nome_cliente TEXT,
  cliente_id INTEGER NOT NULL,
  data_optout TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ativo INTEGER DEFAULT 1,           -- 0=reativado, 1=ativo
  data_reativacao TIMESTAMP,
  UNIQUE(telefone, cliente_id),
  FOREIGN KEY (cliente_id) REFERENCES clientes(id)
);

CREATE INDEX idx_optout_lookup ON opt_outs(telefone, cliente_id, ativo);
```

**Funcionalidade:**
- Cliente responde "SAIR" → registrado em opt_outs
- Sistema higieniza automaticamente antes de disparar
- Cliente pode reativar respondendo "VOLTAR"

### Tabelas de Fila de Trabalho

#### `controle_fila`

Controla o estado global da fila de processamento.

```sql
CREATE TABLE controle_fila (
  id INTEGER PRIMARY KEY DEFAULT 1,
  status VARCHAR(20) DEFAULT 'ativa',    -- 'ativa' ou 'pausada'
  motivo_pausa TEXT,
  pausada_em TIMESTAMP,
  retomada_em TIMESTAMP,
  cliente_id_afetado INTEGER
);
```

**Uso:**
- Singleton (sempre id=1)
- Pausa automática em caso de erro de pagamento da Meta
- Requer confirmação para retomar

#### `jobs`

Fila de trabalho para processamento assíncrono de mensagens.

```sql
CREATE TABLE jobs (
  id SERIAL PRIMARY KEY,
  campanha_id INTEGER NOT NULL,
  cliente_id INTEGER,
  tipo VARCHAR(50) DEFAULT 'envio_whatsapp',
  dados TEXT NOT NULL,               -- JSON com telefone, template, parâmetros
  status VARCHAR(20) DEFAULT 'pending',
  tentativas INTEGER DEFAULT 0,
  max_tentativas INTEGER DEFAULT 3,
  erro TEXT,
  criado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processado_em TIMESTAMP,
  prioridade INTEGER DEFAULT 10,     -- Menor = maior prioridade
  FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
);

CREATE INDEX idx_jobs_status ON jobs(status, criado_em);
CREATE INDEX idx_jobs_campanha ON jobs(campanha_id);
CREATE INDEX idx_jobs_prioridade ON jobs(status, prioridade, criado_em);
```

**Status possíveis:**
- `pending`: Aguardando processamento
- `processing`: Sendo processado
- `completed`: Concluído com sucesso
- `failed`: Falhou após max_tentativas

### Tabelas de Priorização (Infoprodutos)

#### `priorizacoes`

Metadados de cada priorização criada.

```sql
CREATE TABLE priorizacoes (
  id SERIAL PRIMARY KEY,
  cliente_id INTEGER,
  nome TEXT NOT NULL,
  data_criacao TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  total_clientes_entrada INTEGER,
  total_clientes_elegiveis INTEGER,
  total_clientes_excluidos INTEGER,
  status TEXT DEFAULT 'processando',
  modo_scoring TEXT DEFAULT 'completo',  -- 'completo', 'sem_intencao', 'sem_engajamento', 'sem_scoring'
  dados_faltantes TEXT,                   -- JSON: ["intencao","engajamento"]
  arquivo_entrada_url TEXT,
  arquivo_saida_url TEXT,
  arquivo_disparo_url TEXT,
  FOREIGN KEY (cliente_id) REFERENCES clientes(id)
);
```

#### `priorizacao_resultados`

Resultado detalhado por lead da priorização.

```sql
CREATE TABLE priorizacao_resultados (
  id SERIAL PRIMARY KEY,
  priorizacao_id INTEGER NOT NULL,
  id_lead TEXT,
  nome TEXT,
  telefone TEXT,
  email TEXT,
  tags TEXT,                          -- Tags separadas por ||
  data_captura TEXT,
  data_ultima_acao TEXT,
  engajamento_raw INTEGER,            -- Score 0-100
  origem TEXT,
  produto TEXT,
  elegivel INTEGER DEFAULT 0,
  motivo_exclusao TEXT,
  nivel_intencao TEXT,                -- checkout, boleto, pagina_vendas, captura
  intencao_score REAL,
  engajamento_score REAL,
  recencia_score REAL,
  score_final REAL,
  prioridade TEXT,                    -- 'alta', 'media', 'baixa'
  dados_originais TEXT,               -- JSON completo
  FOREIGN KEY (priorizacao_id) REFERENCES priorizacoes(id)
);

CREATE INDEX idx_priorizacao_resultado_elegivel ON priorizacao_resultados(priorizacao_id, elegivel);
CREATE INDEX idx_priorizacao_resultado_score ON priorizacao_resultados(priorizacao_id, score_final DESC);
```

#### `mapeamento_tags`

Mapeamento de tags do produtor para níveis de intenção. Reutilizado entre campanhas.

```sql
CREATE TABLE mapeamento_tags (
  id SERIAL PRIMARY KEY,
  cliente_id INTEGER NOT NULL,
  tag_original TEXT NOT NULL,
  nivel_intencao TEXT NOT NULL CHECK (nivel_intencao IN ('checkout', 'boleto', 'pagina_vendas', 'captura')),
  criado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  atualizado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(cliente_id, tag_original),
  FOREIGN KEY (cliente_id) REFERENCES clientes(id)
);

CREATE INDEX idx_mapeamento_tags_cliente ON mapeamento_tags(cliente_id);
```

## 🔄 Fluxo de Disparo (Sistema de Fila)

O sistema utiliza uma arquitetura assíncrona baseada em fila de trabalho para processar disparos em background.

### Arquitetura da Fila

```
┌──────────────────────────────────────┐
│ 1. POST /disparar                    │
│    (responde IMEDIATAMENTE)          │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 2. Criar campanha no banco           │
│    status: 'em_andamento'            │
│    Retorna campanhaId                │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 3. Adicionar jobs na tabela jobs     │
│    1 job por mensagem                │
│    status: 'pending'                 │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 4. WORKERS PROCESSAM (background)    │
│    - 3 workers paralelos             │
│    - Busca job 'pending'             │
│    - Marca como 'processing'         │
│    - Verifica opt-out                │
│    - Envia via Meta API              │
│    - Salva em mensagens              │
│    - Marca como 'completed'/'failed' │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 5. Atualizar contadores campanha     │
│    enviados++, erros++, etc          │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 6. Finalizar campanha                │
│    Quando todos os jobs terminarem   │
│    status: 'concluida'               │
└──────────────────────────────────────┘
```

### Configuração da Fila

```javascript
const WORKERS_PARALELOS = 3;      // 3 jobs simultâneos
const DELAY_ENTRE_JOBS = 500;     // 500ms entre cada envio
const POLL_INTERVAL = 1000;       // Verifica fila a cada 1s
```

### Operações Atômicas

**PostgreSQL (FOR UPDATE SKIP LOCKED):**
```sql
UPDATE jobs
SET status = 'processing', processado_em = NOW()
WHERE id = (
  SELECT id FROM jobs
  WHERE status = 'pending'
  ORDER BY prioridade ASC, criado_em ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING *
```

**SQLite (melhor esforço):**
```sql
UPDATE jobs
SET status = 'processing'
WHERE id = (
  SELECT id FROM jobs
  WHERE status = 'pending'
  LIMIT 1
)
```

### Controle de Erro e Retry

- **Tentativas:** Máximo 3 tentativas por job
- **Erro de pagamento da Meta:** Pausa automática da fila
- **Retry:** Job volta para status `pending` até atingir max_tentativas

### Higienização de Opt-outs

Antes de adicionar jobs, o sistema:
1. Busca todos os opt-outs ativos do cliente
2. Remove mensagens para esses telefones
3. Atualiza campanha.higienizados

```javascript
POST /upload
{
  "file": <CSV>,
  "clienteId": 1
}
→ Response: {
  linhasValidas: 100,
  linhasHigienizadas: 5,  // Removidas por opt-out
  mensagensParaDisparo: [...]
}
```

## 🔄 Fluxo de Webhook (Resposta do Cliente)

```
1. Cliente responde no WhatsApp
   ↓
2. Meta envia POST /webhook
   ↓
3. Salvar log (webhook_logs) + Responder 200 OK imediatamente
   ↓
4. Processar payload em background:
   - Extrair: telefone, mensagem, timestamp
   - Normalizar telefone (múltiplas variações)
   ↓
5. Detectar comandos especiais:
   - "SAIR" → Registrar opt-out
   - "VOLTAR" → Reativar cliente
   ↓
6. Buscar mensagem enviada:
   - SELECT com variações de telefone
   - Status = "enviado"
   ↓
7. Atualizar mensagem:
   - Status: respondeu
   - Salvar resposta_cliente
   - Incrementar campanhas.respondidos
   ↓
8. Verificar regra 24h:
   - Se não enviou tréplica nas últimas 24h:
     • Enviar tréplica com contato_loja
     • Marcar resposta_automatica_enviada = 1
```

### Detecção de Opt-out/Opt-in

```javascript
// Cliente responde "SAIR"
if (mensagem.toUpperCase().includes('SAIR')) {
  await registrarOptOut(telefone, clienteId, nome);
  await enviarTexto(telefone, '✅ Você foi removido da lista.');
}

// Cliente responde "VOLTAR"
if (mensagem.toUpperCase().includes('VOLTAR')) {
  await reativarCliente(telefone, clienteId);
  await enviarTexto(telefone, '✅ Bem-vindo de volta!');
}
```

## 📞 Normalização de Telefones

**Problema:** Meta envia telefones em formatos variados.

**Exemplos:**
- Webhook: `5521979669947` (país + DDD + número)
- Banco: `21979669947` (sem país)
- OU: `2179669947` (sem o 9)

**Solução:** Gera múltiplas variações e busca todas:

```javascript
555189250478 → [
  "555189250478",    // Original
  "5189250478",      // Sem 55
  "51989250478",     // Sem 55 + com 9
  "55519250478",     // Com 55 + sem 9
  // ... todas combinações
]
```

Busca SQL: `WHERE (telefone = ? OR telefone = ? OR ...)`

## 🎯 Sistema de Priorização de Leads (Infoprodutos)

O sistema possui um módulo de priorização de leads para infoprodutos, baseado em 3 dimensões: intenção de compra, engajamento e recência. O produtor mapeia suas tags para níveis de intenção e o sistema calcula scores automaticamente com fallback quando faltam dados.

### Fluxo de Priorização

```
┌──────────────────────────────────────┐
│ 1. Upload CSV com dados dos leads    │
│    POST /priorizacoes/upload          │
│    Campos: nome, telefone,            │
│    data_captura, tags, engajamento,   │
│    data_ultima_acao, email, etc.      │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 2. Mapear Tags de Intenção           │
│    GET /priorizacoes/:id/tags-nao-    │
│        mapeadas                       │
│    POST /clientes/:id/mapeamento-tags │
│    Tags → checkout, boleto,           │
│           pagina_vendas, captura      │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 3. Aplicar Filtros de Elegibilidade  │
│    POST /priorizacoes/:id/aplicar-   │
│         filtros                       │
│    - Telefone válido                  │
│    - Opt-out                          │
│    - Lead frio (>12m sem engajamento) │
│    - Dedup por telefone               │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 4. Calcular Scores                    │
│    POST /priorizacoes/:id/calcular-  │
│         scores                        │
│    Score = 0.40×Intenção              │
│          + 0.30×Engajamento           │
│          + 0.30×Recência              │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 5. Classificar Prioridade             │
│    ALTA  (Score ≥ 0.70)               │
│    MÉDIA (Score ≥ 0.40)               │
│    BAIXA (Score < 0.40)               │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 6. Gerar Arquivo para Disparo        │
│    GET /priorizacoes/:id/download-   │
│        disparo                        │
└──────────────────────────────────────┘
```

### Colunas do CSV de Entrada

```
Obrigatórias:
- nome: Nome do lead
- telefone: Telefone com DDD
- data_captura: Data de captura (DD/MM/YYYY)

Opcionais:
- email: Email do lead
- tags: Tags separadas por || (ex: webinar_maio||abandono_carrinho)
- engajamento: Score 0-100 (ex: Hotmart Send)
- data_ultima_acao: Data da última ação relevante
- origem: Formulário/campanha de origem
- produto: Produto de interesse
```

### Critérios de Elegibilidade

1. **Telefone válido**: Lead precisa ter telefone preenchido
2. **Opt-out**: Verificar na tabela `opt_outs`
3. **Lead não muito frio**: >12 meses sem ação E engajamento = 0 → excluir
4. **Dedup por telefone**: Mesmo telefone múltiplas vezes → manter o melhor registro

### Fórmula do Score

```
Score = (0.40 × Intenção) + (0.30 × Engajamento) + (0.30 × Recência)
```

**Intenção (peso 0.40)** — Baseada em tags mapeadas pelo produtor:
| Nível        | Score | Exemplos                              |
|-------------|-------|---------------------------------------|
| checkout    | 1.0   | abandono_carrinho, cartao_recusado    |
| boleto      | 0.8   | boleto_gerado, pix_expirado           |
| pagina_vendas | 0.4 | visitou_pagina, clicou_oferta         |
| captura     | 0.1   | lead genérico (padrão)                |

**Engajamento (peso 0.30)** — Score do Hotmart Send (0-100):
| Faixa    | Score |
|----------|-------|
| 70-100   | 1.0   |
| 40-69    | 0.6   |
| 10-39    | 0.3   |
| 0-9      | 0.0   |

**Recência (peso 0.30)** — Dias desde max(data_captura, data_ultima_acao):
| Faixa       | Score |
|-------------|-------|
| 0-30 dias   | 1.0   |
| 31-90 dias  | 0.7   |
| 91-180 dias | 0.4   |
| 181-365 dias| 0.2   |
| >365 dias   | 0.0   |

### Fallback (degradação do modelo)

- **Sem intenção** (produtor sem tags): `Score = 0.50×Engajamento + 0.50×Recência`
- **Sem engajamento**: `Score = 0.55×Intenção + 0.045 + 0.30×Recência`
- **Só nome + telefone**: Sem scoring, disparo em ordem aleatória

### Classificação Final

```
Score ≥ 0.70  → Prioridade ALTA
Score ≥ 0.40  → Prioridade MÉDIA
Score < 0.40  → Prioridade BAIXA
```

### Endpoints de Priorização

```
GET    /priorizacoes                          # Listar todas
POST   /priorizacoes/upload                   # Upload arquivo
GET    /priorizacoes/:id/tags-nao-mapeadas    # Tags sem mapeamento
POST   /clientes/:id/mapeamento-tags          # Salvar mapeamento de tags
GET    /clientes/:id/mapeamento-tags          # Listar mapeamento
POST   /priorizacoes/:id/aplicar-filtros      # Aplicar filtros
POST   /priorizacoes/:id/calcular-scores      # Calcular scores
GET    /priorizacoes/:id                      # Detalhes
GET    /priorizacoes/:id/download             # Download completo
GET    /priorizacoes/:id/download-disparo     # Download para disparo
GET    /priorizacoes/:id/excluidos            # Ver excluídos
GET    /priorizacoes/:id/estatisticas         # Estatísticas
```

## 📱 Embedded Signup (Onboarding de Clientes)

Fluxo público para clientes conectarem sua conta WhatsApp Business ao sistema, sem necessidade de cadastro manual pelo admin.

### Fluxo Completo

```
┌──────────────────────────────────────┐
│ 1. Cliente acessa /signup.html       │
│    Preenche: nome, email, WhatsApp   │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 2. Facebook JS SDK + FB.login()      │
│    config_id: META_CONFIG_ID         │
│    response_type: 'code'             │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 3. Meta retorna via callback:        │
│    - code (OAuth authorization)      │
│    - phone_number_id (via postMsg)   │
│    - waba_id (via postMessage)       │
└──────────────────────────────────────┘
                ↓
┌──────────────────────────────────────┐
│ 4. POST /api/embedded-signup         │
│    Backend processa:                 │
│    a) Troca code por User Token      │
│    b) Converte p/ System User Token  │
│    c) Busca phone_number_id (se N/A) │
│    d) Inscreve WABA no webhook       │
│    e) Cria/atualiza cliente no banco │
└──────────────────────────────────────┘
```

### Conversão para System User Token

O token obtido via OAuth é temporário (~60 dias). O sistema converte automaticamente para um System User Token permanente:

```
POST https://graph.facebook.com/v21.0/{BM_ID}/system_user_access_tokens
{
  business_app: META_APP_ID,
  appsecret_proof: HMAC-SHA256(userToken, META_APP_SECRET),
  scope: "whatsapp_business_management,whatsapp_business_messaging",
  set_token_expires_in_60_days: false,
  access_token: userToken
}
```

Se a conversão falhar, o sistema armazena o user token temporário e loga o aviso.

### Rate Limiting

Proteção contra abuso no endpoint público:
- **Limite:** 5 requests por IP a cada 10 minutos
- **Implementação:** In-memory Map (mesmo padrão de `activeSessions`)
- **Resposta:** HTTP 429 quando excedido

### Inscrição no Webhook

Após o signup, o sistema automaticamente inscreve o WABA no webhook do app:

```
POST https://graph.facebook.com/v21.0/{waba_id}/subscribed_apps
```

Isso garante que mensagens recebidas no novo número sejam roteadas para o `POST /webhook` existente.

### Endpoints

```
GET    /api/embedded-signup/config    # Retorna appId e configId (público)
POST   /api/embedded-signup           # Processa signup completo (público)
```

### Variáveis de Ambiente

| Variável | Descrição |
|----------|-----------|
| `META_APP_ID` | Facebook App ID (público, usado no JS SDK) |
| `META_APP_SECRET` | Facebook App Secret (privado, usado no token exchange) |
| `META_CONFIG_ID` | Embedded Signup Configuration ID (do Meta Developer Portal) |

### Configuração no Meta App Dashboard

Para o Embedded Signup funcionar, configurar no Facebook Login for Business > Settings:
- **Allowed Domains for JavaScript SDK:** Adicionar domínio de produção
- **Valid OAuth Redirect URIs:** Adicionar domínio de produção
- Ambos devem usar HTTPS (Railway fornece automaticamente)

## 🔌 Integração: Meta WhatsApp API

### Envio de Template sem Mídia

**Endpoint:**
```
POST https://graph.facebook.com/v21.0/{phone_id}/messages
```

**Payload:**
```json
{
  "messaging_product": "whatsapp",
  "to": "5521979669947",
  "type": "template",
  "template": {
    "name": "reativacao_cliente",
    "language": { "code": "pt_BR" },
    "components": [
      {
        "type": "body",
        "parameters": [
          { "type": "text", "text": "João" },
          { "type": "text", "text": "Tênis Nike" }
        ]
      }
    ]
  }
}
```

### Envio de Template com Imagem

**Payload:**
```json
{
  "messaging_product": "whatsapp",
  "to": "5521979669947",
  "type": "template",
  "template": {
    "name": "oferta_imagem",
    "language": { "code": "pt_BR" },
    "components": [
      {
        "type": "header",
        "parameters": [
          {
            "type": "image",
            "image": {
              "link": "https://res.cloudinary.com/..."
            }
          }
        ]
      },
      {
        "type": "body",
        "parameters": [
          { "type": "text", "text": "João" }
        ]
      }
    ]
  }
}
```

### Webhook da Meta

**Formato recebido:**
```json
{
  "object": "whatsapp_business_account",
  "entry": [{
    "changes": [{
      "field": "messages",
      "value": {
        "messages": [{
          "from": "5521979669947",
          "timestamp": "1766417132",
          "type": "text",
          "text": { "body": "Tenho interesse!" }
        }]
      }
    }]
  }]
}
```

## 🖼️ Integração: Cloudinary

### Configuração

```javascript
const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});
```

### Upload de Mídia

**Endpoint:** `POST /upload-midia`

```javascript
app.post('/upload-midia', upload.single('arquivo'), async (req, res) => {
  const uploadStream = cloudinary.uploader.upload_stream({
    folder: 'whatsapp-disparos',
    resource_type: 'auto',  // Detecta tipo automaticamente
    public_id: `midia_${Date.now()}`
  });

  uploadStream.end(req.file.buffer);
});
```

**Request:**
```bash
curl -X POST http://localhost:3000/upload-midia \
  -F "arquivo=@imagem.jpg"
```

**Response:**
```json
{
  "sucesso": true,
  "url": "https://res.cloudinary.com/xxxxx/image/upload/v1702398765/whatsapp-disparos/midia_1702398765.jpg",
  "public_id": "whatsapp-disparos/midia_1702398765",
  "tipo": "image",
  "formato": "jpg",
  "tamanho": 245678
}
```

### Uso em Templates WhatsApp

A URL retornada é usada diretamente no template:

```json
{
  "type": "template",
  "template": {
    "components": [
      {
        "type": "header",
        "parameters": [{
          "type": "image",
          "image": {
            "link": "https://res.cloudinary.com/.../imagem.jpg"
          }
        }]
      }
    ]
  }
}
```

### Tipos de Mídia Suportados

- **Imagens:** JPG, PNG, GIF (max 5MB)
- **Documentos:** PDF, DOC, DOCX, XLS, XLSX (max 100MB)
- **Vídeos:** MP4, MOV (max 16MB)

## 📡 Endpoints da API

### Autenticação

```
POST   /login                     # Autenticar usuário
POST   /logout                    # Encerrar sessão
GET    /health                    # Health check público
```

### Clientes (Multi-tenant)

```
GET    /clientes                  # Listar todos os clientes
GET    /clientes/:id              # Detalhes de um cliente
POST   /clientes                  # Criar novo cliente
PUT    /clientes/:id              # Atualizar cliente
DELETE /clientes/:id              # Desativar cliente (soft delete)
PATCH  /clientes/:id/toggle-status  # Ativar/desativar
GET    /clientes/:id/campanhas    # Listar campanhas do cliente
GET    /clientes/:id/estatisticas # Estatísticas do cliente
```

### Campanhas de Disparo

```
POST   /disparar                  # Criar e disparar campanha
GET    /campanhas                 # Listar todas as campanhas
GET    /campanhas/:id             # Detalhes + mensagens
GET    /campanhas/cliente/:nome   # Campanhas de um cliente
POST   /campanhas/:id/corrigir-status  # Corrigir status travado
```

### Upload de Arquivos

```
POST   /upload                    # Upload CSV com dados
POST   /upload-midia              # Upload imagem/PDF (Cloudinary)
POST   /gerar-mensagens           # Processar template + CSV
```

### Webhook (Respostas dos Clientes)

```
GET    /webhook                   # Verificação da Meta
POST   /webhook                   # Receber respostas dos clientes
GET    /webhook-logs              # Listar logs dos webhooks
GET    /webhook-logs/:id          # Detalhes de um log
POST   /simular-resposta          # Simular resposta (testes)
```

### Fila de Trabalho

```
GET    /fila/status               # Status atual da fila
POST   /fila/pausar               # Pausar processamento
POST   /fila/retomar              # Retomar (com confirmação)
GET    /fila/estatisticas/:campanhaId  # Stats de uma campanha
```

### Relatórios

```
POST   /relatorios/sintetico      # Agregado por campanha
POST   /relatorios/analitico      # Detalhado por mensagem
GET    /relatorios/opt-outs       # Lista opt-outs
GET    /relatorios/opt-outs/stats # Estatísticas opt-outs
```

### Priorização (Modelo ROI)

```
GET    /priorizacoes              # Listar todas
POST   /priorizacoes/upload       # Upload arquivo cliente
POST   /priorizacoes/:id/aplicar-filtros    # Etapa 1
POST   /priorizacoes/:id/calcular-scores    # Etapa 2
GET    /priorizacoes/:id          # Detalhes da priorização
GET    /priorizacoes/:id/download # Baixar resultados
GET    /priorizacoes/:id/download-disparo  # Arquivo para disparo
GET    /priorizacoes/:id/estatisticas      # Stats
```

### Debug (Desenvolvimento)

```
GET    /debug/config              # Configuração do banco
GET    /debug/clientes-raw        # Todos os clientes (sem filtros)
GET    /debug/database            # Dump completo do banco
POST   /debug/sql                 # Executar SELECT personalizado
GET    /templates                 # Templates disponíveis
```

## 🔒 Segurança

### Autenticação Token-Based

- ✅ Tokens gerados com `crypto.randomBytes(32)`
- ✅ Validade de 24 horas
- ✅ Armazenamento em memória (Map)
- ✅ Middleware protege todas as rotas exceto públicas

### Webhook Verification

```javascript
app.get('/webhook', (req, res) => {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;

  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});
```

### Proteções Implementadas

- ✅ Autenticação Token Bearer em todas as rotas
- ✅ Variáveis sensíveis em `.env`
- ✅ Validação de inputs em todos os endpoints
- ✅ Soft delete (clientes nunca são apagados)
- ✅ Logs de webhook (auditoria completa)
- ✅ Prepared statements (previne SQL injection)
- ✅ Opt-out automático com higienização
- ✅ Controle de tréplica (1x a cada 24h)

### Próximas melhorias

- ⏳ Rate limiting por IP
- ⏳ Criptografia de tokens no banco
- ⏳ HTTPS obrigatório em produção
- ⏳ Audit logs persistentes

## ⚠️ Tratamento de Erros

### Erros Globais

```javascript
// Promise rejection não tratada
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED PROMISE REJECTION:', reason);
  // NÃO faz process.exit() - servidor continua
});

// Exceção não capturada
process.on('uncaughtException', (error) => {
  console.error('❌ UNCAUGHT EXCEPTION:', error);
  // NÃO faz process.exit() - servidor continua
});

// SIGTERM (Shutdown graceful)
process.on('SIGTERM', () => {
  console.log('⚠️ SIGTERM recebido - shutdown graceful...');
  setTimeout(() => process.exit(0), 1000);
});
```

### Erros da Meta API

```javascript
const errosConhecidos = {
  131031: 'Número não está no WhatsApp',
  131026: 'Número bloqueou mensagens comerciais',
  131047: 'Atingiu limite de mensagens por segundo',
  131051: 'Template não encontrado ou não aprovado',
  131056: 'Número de destino inválido',
  190:    'Token de acesso inválido ou expirado',
  368:    'Conta temporariamente bloqueada por spam'
};
```

### Pausa Automática por Erro de Pagamento

```javascript
// Detecta erro de pagamento e pausa fila
if (isErroPagamentoMeta(resultado)) {
  await pausarFila('ERRO_PAGAMENTO_META', cliente_id);
  console.error('🚨 FILA PAUSADA - Erro de pagamento detectado!');
}

// Retomar requer confirmação
POST /fila/retomar
{
  "confirmacao": "PROBLEMA_RESOLVIDO"
}
```

### Retry com Limite

- **Máximo 3 tentativas** por job
- Job volta para status `pending` após falha
- Após 3 tentativas → status `failed` (não tenta mais)

## 📊 Performance e Escalabilidade

### Métricas Atuais

| Métrica | Valor Atual | Limite |
|---------|-------------|---------|
| **Disparos/min** | ~60 (1 msg/s) | Rate limit Meta |
| **Workers paralelos** | 3 simultâneos | Configurável |
| **Banco de dados** | PostgreSQL (produção) / SQLite (dev) | ~100k+ mensagens |
| **Upload CSV** | 10MB max | Memória |
| **Upload mídia** | 100MB (Cloudinary) | Configurável |
| **Sessões ativas** | Em memória (Map) | Sem limite técnico |

### Índices de Banco (Performance)

```sql
-- Mensagens
CREATE INDEX idx_mensagens_campanha ON mensagens(campanha_id);
CREATE INDEX idx_mensagens_status ON mensagens(status, data_envio);
CREATE INDEX idx_mensagens_telefone ON mensagens(telefone);

-- Jobs
CREATE INDEX idx_jobs_status ON jobs(status, criado_em);
CREATE INDEX idx_jobs_campanha ON jobs(campanha_id);
CREATE INDEX idx_jobs_prioridade ON jobs(status, prioridade, criado_em);

-- Opt-outs
CREATE INDEX idx_optout_lookup ON opt_outs(telefone, cliente_id, ativo);

-- Priorização
CREATE INDEX idx_priorizacao_resultado_elegivel ON priorizacao_resultados(priorizacao_id, elegivel);
CREATE INDEX idx_priorizacao_resultado_score ON priorizacao_resultados(priorizacao_id, score_roi DESC);
```

### Arquitetura Atual

```
┌─────────────────────────────────────────┐
│ Express.js (Node.js)                    │
│ - API REST                              │
│ - Autenticação Token Bearer             │
│ - Middleware de proteção                │
└─────────────────────────────────────────┘
                  ↓
┌─────────────────────────────────────────┐
│ Sistema de Fila (database.js + fila.js) │
│ - 3 workers paralelos                   │
│ - Operações atômicas                    │
│ - Pausa automática em erro crítico      │
└─────────────────────────────────────────┘
                  ↓
┌─────────────────────────────────────────┐
│ PostgreSQL (Railway)                    │
│ - Pool de 20 conexões                   │
│ - Índices otimizados                    │
│ - FOR UPDATE SKIP LOCKED                │
└─────────────────────────────────────────┘
                  ↓
┌─────────────────────────────────────────┐
│ Integrações Externas                    │
│ - Meta WhatsApp Business API            │
│ - Cloudinary (mídia)                    │
└─────────────────────────────────────────┘
```

### Roadmap de Escalabilidade

**✅ Fase 1 (até 10 clientes) - ATUAL:**
- PostgreSQL em produção
- Sistema de fila customizado
- Workers paralelos (3)
- Railway Pro tier

**⏳ Fase 2 (10-50 clientes):**
- Redis para cache de sessões
- Aumentar workers (5-10)
- Bull/BullMQ para fila distribuída
- Monitoring (Datadog/Sentry)

**⏳ Fase 3 (50+ clientes):**
- Microserviços (API, Workers, Webhooks)
- Load balancer
- Replica de leitura (PostgreSQL)
- CDN para mídia

## 🐛 Debugging

### Logs Estruturados

```
# Inicialização
🚀 Inicializando sistema de fila de trabalho...
✅ Sistema de fila inicializado
🐘 Usando PostgreSQL (Produção)
✅ Conectado ao PostgreSQL com sucesso!

# Disparo
📤 Enviando template "reativacao_cliente" para 5521987654321
✅ Template enviado para 5521987654321

# Webhook
📩 Webhook recebido
📱 RESPOSTA RECEBIDA de 5521987654321!
✅ Mensagem encontrada no banco
📤 Enviando tréplica automática

# Erros
❌ Erro ao enviar template: Número não está no WhatsApp
🚨 ERRO DE PAGAMENTO DETECTADO - Pausando fila!
```

### Endpoints de Debug

```
GET    /debug/config              # Configuração do banco
GET    /debug/clientes-raw        # Todos os clientes
GET    /debug/database            # Dump completo
POST   /debug/sql                 # Query personalizada
GET    /webhook-logs              # Logs de webhooks
GET    /fila/status               # Status da fila
POST   /simular-resposta          # Testar webhook
```

---

**Última atualização:** Janeiro 2026
**Versão:** 2.0 (com sistema de fila e priorização ROI)