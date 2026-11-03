# MVP Disparador WhatsApp

Sistema de disparo em massa de mensagens WhatsApp para reativação de clientes inativos. Desenvolvido para franquias que precisam enviar campanhas personalizadas em escala.

## 🎯 Funcionalidades

- ✅ Upload de CSV com dados dos clientes
- ✅ Upload de imagens/PDFs (Cloudinary)
- ✅ Disparo via WhatsApp Business API (Meta)
- ✅ Templates personalizados com variáveis dinâmicas
- ✅ Webhook para receber respostas dos clientes
- ✅ Tréplica automática (1x a cada 24h)
- ✅ Multi-tenant (múltiplos clientes/franquias)
- ✅ Embedded Signup (onboarding automático via Meta)
- ✅ Histórico completo de campanhas
- ✅ Métricas e estatísticas

## 🏗️ Arquitetura

**Stack:**
- Node.js + Express
- **PostgreSQL** (produção) / SQLite (desenvolvimento)
- Meta WhatsApp Business API
- Cloudinary (storage de mídia)
- Railway (deploy)

**Estrutura:**
```
├── index.js          # Servidor principal + endpoints
├── whatsapp.js       # Integração Meta API
├── database.js       # Setup do banco (PostgreSQL/SQLite)
├── fila.js           # Sistema de fila de trabalho
├── priorizacao/      # Módulo de priorização de leads (infoprodutos)
├── public/
│   ├── index.html    # Redirect (login/app)
│   ├── login.html    # Login admin
│   ├── app.html      # Interface admin (SPA)
│   └── signup.html   # Embedded Signup (público)
└── data/
    └── disparador.db # Banco de dados SQLite (dev)
```

## 🚀 Setup Local

### 1. Pré-requisitos
- Node.js 18+
- Conta Meta Business (WhatsApp API)
- Conta Cloudinary (grátis)

### 2. Instalação

```bash
# Clonar repositório
git clone https://github.com/pedrohlcastros/mvp-disparador
cd mvp-disparador

# Instalar dependências
npm install

# Criar arquivo .env
cp .env.example .env
```

### 3. Configurar variáveis de ambiente

Edite `.env`:

```bash
# Meta WhatsApp Business API
WHATSAPP_TOKEN=seu_token_meta_aqui
WHATSAPP_PHONE_ID=seu_phone_id_padrao

# Webhook
VERIFY_TOKEN=meu_token_secreto_123

# Cloudinary
CLOUDINARY_CLOUD_NAME=seu_cloud_name
CLOUDINARY_API_KEY=sua_api_key
CLOUDINARY_API_SECRET=seu_api_secret

# Meta Embedded Signup (onboarding de clientes)
META_APP_ID=your_facebook_app_id
META_APP_SECRET=your_facebook_app_secret
META_CONFIG_ID=your_embedded_signup_config_id

# Servidor
PORT=8080
```

### 4. Rodar localmente

```bash
npm start
```

Acesse: `http://localhost:8080`

## 📊 Banco de Dados

### Sistema Híbrido Inteligente:

O sistema detecta automaticamente qual banco usar:

- **🐘 PostgreSQL (Produção - Railway)**
  - Dados persistentes (nunca perdem)
  - Configuração automática via `DATABASE_URL`
  - Backup e alta disponibilidade

- **💾 SQLite (Desenvolvimento Local)**
  - Zero configuração
  - Arquivo `disparador.db`
  - Rápido e simples para testar

### Estrutura de tabelas:

**`clientes`**
- Armazena dados dos clientes/franquias
- Phone Number ID, WABA ID e Token por cliente

**`campanhas`**
- Histórico de campanhas disparadas
- Vinculada ao cliente via `cliente_id`

**`mensagens`**
- Mensagens individuais enviadas
- Status: enviado, erro, respondeu
- Dados de tréplica automática

**`webhook_logs`**
- Logs de webhooks recebidos da Meta
- Para debug e auditoria

## 🔌 API Endpoints

### Clientes

```bash
GET    /clientes              # Listar todos
GET    /clientes/:id          # Buscar específico
POST   /clientes              # Criar novo
PUT    /clientes/:id          # Atualizar
DELETE /clientes/:id          # Desativar
GET    /clientes/:id/estatisticas  # Métricas do cliente
```

### Campanhas

```bash
POST   /disparar              # Criar e disparar campanha
GET    /campanhas             # Listar todas
GET    /campanhas/:id         # Detalhes + mensagens
GET    /campanhas/cliente/:nome  # Filtrar por cliente
```

### Upload

```bash
POST   /upload                # Upload CSV
POST   /upload-midia          # Upload imagem/PDF
```

### Webhook

```bash
GET    /webhook               # Verificação Meta
POST   /webhook               # Receber notificações
GET    /webhook-logs          # Listar logs
```

### Embedded Signup (Público)

```bash
GET    /api/embedded-signup/config    # Config pública (appId, configId)
POST   /api/embedded-signup           # Processar signup do cliente
```

### Debug

```bash
GET    /debug/database        # Ver todas as tabelas
POST   /simular-resposta      # Simular resposta de cliente
```

## 🔐 Segurança

**Variáveis sensíveis:**
- Tokens da Meta em variáveis de ambiente
- Nunca commitar `.env`
- Webhook com verify token

**Boas práticas:**
- Rate limiting (futuro)
- Validação de inputs
- Sanitização de dados

## 🌐 Deploy (Railway)

### ⚡ Setup Rápido

1. **Adicionar PostgreSQL Database** no Railway (IMPORTANTE!)
2. Conectar GitHub ao projeto
3. Adicionar variáveis de ambiente
4. Deploy automático a cada push

### 📖 Guia Completo

Veja o guia detalhado: **[RAILWAY_SETUP.md](./RAILWAY_SETUP.md)**

### Variáveis obrigatórias:
```bash
WHATSAPP_TOKEN=seu_token
VERIFY_TOKEN=seu_token_webhook
CLOUDINARY_CLOUD_NAME=seu_cloud_name
CLOUDINARY_API_KEY=sua_api_key
CLOUDINARY_API_SECRET=seu_api_secret
META_APP_ID=your_facebook_app_id
META_APP_SECRET=your_facebook_app_secret
META_CONFIG_ID=your_embedded_signup_config_id
NODE_ENV=production
```

**Nota:** `DATABASE_URL` é criada automaticamente ao adicionar PostgreSQL!

### URL de produção:
```
https://mvp-disparador-production.up.railway.app
```

## 📱 Fluxo de Uso

### 1. Cadastrar Cliente
- **Self-service:** Cliente acessa `/signup.html` e conecta WhatsApp via Embedded Signup
- **Manual:** Admin cadastra via painel em `/app.html` > Clientes > Novo Cliente

### 2. Criar Campanha
- Upload CSV com dados dos clientes
- (Opcional) Upload imagem/PDF
- Selecionar cliente
- Configurar template
- Disparar

### 3. Acompanhar
- Consultar status da campanha
- Ver métricas (enviados, erros, respondidos)

### 4. Respostas Automáticas
- Cliente responde → Webhook recebe
- Sistema registra resposta
- Envia tréplica automática (1x/24h)

## 🔧 Tecnologias

| Tecnologia | Versão | Uso |
|------------|--------|-----|
| Node.js | 18+ | Runtime |
| Express | 4.x | Framework web |
| SQLite3 | 5.x | Banco de dados |
| Axios | 1.x | HTTP client |
| Multer | 1.x | Upload de arquivos |
| CSV-Parser | 3.x | Parse de CSV |
| Cloudinary | 2.x | Storage de mídia |
| Dotenv | 16.x | Variáveis de ambiente |

## 📞 Integrações Externas

### Meta WhatsApp Business API
- **Endpoint:** `https://graph.facebook.com/v21.0`
- **Autenticação:** Bearer token
- **Docs:** https://developers.facebook.com/docs/whatsapp

### Cloudinary
- **Uso:** Upload e storage de mídias
- **Free tier:** 25GB, 25k transformações/mês
- **Docs:** https://cloudinary.com/documentation

## 🐛 Troubleshooting

**Mensagens não chegam:**
- Verificar Phone Number ID
- Verificar token válido
- Conta Meta aprovada para produção?

**Webhook não recebe respostas:**
- Callback URL configurada na Meta?
- Verify token correto?
- Subscribed em "messages"?

**Tréplica não enviada:**
- Verificar logs do Railway
- Telefone na allow list (modo dev)?
- Já enviou tréplica nas últimas 24h?

**Upload de mídia falha:**
- Credenciais Cloudinary corretas?
- Arquivo maior que 10MB?
- Formato suportado?

## 📈 Métricas

O sistema rastreia:
- Total de campanhas por cliente
- Taxa de entrega (enviados/total)
- Taxa de erro
- Taxa de resposta
- Tempo de processamento

## 🔮 Roadmap

Veja `TODO.md` para próximas funcionalidades planejadas.

## 📄 Licença

Propriedade privada - Uso interno.

## 👥 Contribuindo

Sistema em desenvolvimento ativo. Para contribuir:
1. Ler `ARCHITECTURE.md`
2. Ler `DEVELOPMENT_HISTORY.md`
3. Seguir padrões do código existente

## 📧 Contato

Para dúvidas técnicas, consultar a documentação em `/docs`.

---

**Última atualização:** Abril 2026