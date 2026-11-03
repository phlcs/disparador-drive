# 🚂 Guia de Deploy no Railway

Este guia mostra como fazer deploy da aplicação no Railway com PostgreSQL.

## 📋 Pré-requisitos

1. Conta no Railway (https://railway.app)
2. Repositório GitHub conectado
3. Credenciais da Meta WhatsApp Business API
4. Credenciais do Cloudinary

## 🚀 Passo a Passo

### 1. Criar Projeto no Railway

1. Acesse https://railway.app
2. Clique em "New Project"
3. Selecione "Deploy from GitHub repo"
4. Escolha o repositório `mvp-disparador`

### 2. Adicionar PostgreSQL Database

**IMPORTANTE:** Este passo é crucial para que os dados não sejam perdidos!

1. No projeto criado, clique em "+ New"
2. Selecione "Database"
3. Escolha "Add PostgreSQL"
4. Aguarde a criação do banco de dados

**O Railway vai criar automaticamente a variável `DATABASE_URL`** ✅

### 3. Conectar Database ao Serviço

1. Vá em "Settings" do seu serviço (mvp-disparador)
2. Na seção "Service Variables", você verá que `DATABASE_URL` foi adicionada automaticamente
3. Se não aparecer, clique em "New Variable" → "Add Reference" → Selecione o PostgreSQL criado

### 4. Adicionar Variáveis de Ambiente

No painel do seu serviço, vá em "Variables" e adicione:

```bash
# Meta WhatsApp Business API
WHATSAPP_TOKEN=seu_token_da_meta_aqui
VERIFY_TOKEN=seu_token_secreto_webhook

# Cloudinary
CLOUDINARY_CLOUD_NAME=seu_cloud_name
CLOUDINARY_API_KEY=sua_api_key
CLOUDINARY_API_SECRET=seu_api_secret

# Ambiente
NODE_ENV=production
```

**Variáveis que NÃO precisam ser adicionadas:**
- ✅ `PORT` - Railway define automaticamente
- ✅ `DATABASE_URL` - Criada automaticamente pelo PostgreSQL addon

### 5. Deploy Automático

1. Faça push para o branch principal do GitHub
2. O Railway detectará automaticamente e iniciará o deploy
3. Aguarde a build completar

### 6. Verificar Logs

1. Vá na aba "Deployments"
2. Clique no deployment ativo
3. Veja os logs em tempo real
4. Você deve ver: `🐘 Usando PostgreSQL (Produção)` e `✅ Conectado ao PostgreSQL`

### 7. Configurar Webhook da Meta

1. Obtenha a URL pública do Railway (exemplo: `https://seu-app.up.railway.app`)
2. Vá no Meta App Dashboard
3. Configure o webhook:
   - **Callback URL:** `https://seu-app.up.railway.app/webhook`
   - **Verify Token:** O mesmo valor da variável `VERIFY_TOKEN`
4. Subscribe nos eventos: `messages`

## ✅ Verificação

Para verificar se tudo está funcionando:

1. Acesse: `https://seu-app.up.railway.app`
2. Deve retornar: `{"status":"ok","database":"connected"}`
3. Teste cadastrar um cliente pela interface
4. Faça um novo deploy
5. **Os clientes devem continuar lá!** 🎉

## 🔧 Comandos Úteis

### Ver logs em tempo real:
```bash
railway logs
```

### Conectar ao banco de dados:
```bash
railway connect postgresql
```

### Ver variáveis de ambiente:
```bash
railway variables
```

## 🐛 Troubleshooting

### Problema: "Cannot find module 'pg'"

**Solução:** O Railway deve instalar automaticamente. Se não:
1. Verifique se `package.json` tem `"pg": "^8.11.3"` nas dependencies
2. Force rebuild no Railway

### Problema: Erro ao conectar ao PostgreSQL

**Verificar:**
1. PostgreSQL addon está criado?
2. Variável `DATABASE_URL` existe?
3. Database e serviço estão no mesmo projeto?

**Solução:**
- Vá em Settings → Networking → Adicione o database ao mesmo network

### Problema: Clientes somem após deploy

**Causa:** Está usando SQLite ao invés de PostgreSQL

**Verificar nos logs:**
- ✅ Deve ver: `🐘 Usando PostgreSQL (Produção)`
- ❌ Se ver: `💾 Usando SQLite (Desenvolvimento Local)` → DATABASE_URL não está configurada

**Solução:**
1. Confirme que PostgreSQL addon foi criado
2. Confirme que `DATABASE_URL` existe nas variáveis
3. Redeploy

### Problema: Webhook não funciona

**Verificar:**
1. URL do webhook está correta?
2. VERIFY_TOKEN é o mesmo no Railway e na Meta?
3. Subscribed em "messages"?

**Testar:**
```bash
curl https://seu-app.up.railway.app/webhook?hub.mode=subscribe&hub.verify_token=SEU_TOKEN&hub.challenge=TESTE
```

Deve retornar: `TESTE`

## 📊 Monitoramento

O Railway oferece:
- ✅ Logs em tempo real
- ✅ Métricas de CPU e Memória
- ✅ Restart automático em caso de crash
- ✅ Deploy automático via GitHub

## 💰 Custos

- **PostgreSQL:** Free tier com 100MB storage
- **Serviço:** $5/mês após trial (500h grátis)
- **Recomendação:** Monitore uso no dashboard

## 🔒 Segurança

**Boas práticas:**
1. ✅ Nunca commitar arquivo `.env`
2. ✅ Usar tokens fortes para VERIFY_TOKEN
3. ✅ Manter WHATSAPP_TOKEN seguro
4. ✅ Rotacionar tokens periodicamente
5. ✅ Limitar IPs se possível (Railway Pro)

## 📚 Links Úteis

- Railway Docs: https://docs.railway.app
- PostgreSQL Addon: https://docs.railway.app/databases/postgresql
- Meta WhatsApp Docs: https://developers.facebook.com/docs/whatsapp

---

**Última atualização:** Dezembro 2025

Qualquer dúvida, consulte a documentação do Railway ou abra uma issue no GitHub.
