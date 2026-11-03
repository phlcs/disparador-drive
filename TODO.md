# TODO - Roadmap de Melhorias

Lista priorizada de melhorias, features e correções para o MVP Disparador WhatsApp.

## 🚨 Crítico (Fazer ANTES de escalar)

### 1. Testes Automatizados
**Prioridade:** 🔴 Alta  
**Esforço:** 2-3 dias

**O que fazer:**
- [ ] Configurar Jest
- [ ] Testes unitários: `whatsapp.js` (envio de mensagens)
- [ ] Testes unitários: `database.js` (queries)
- [ ] Testes de integração: endpoints principais
- [ ] Mocks da Meta API
- [ ] CI/CD com testes (GitHub Actions)

**Por que é crítico:**
- Zero testes atualmente
- Qualquer mudança pode quebrar produção
- Confiança para refatorar

**Como começar:**
```bash
npm install --save-dev jest supertest
```

### 2. Retry Logic em Envios
**Prioridade:** 🔴 Alta  
**Esforço:** 1-2 dias

**O que fazer:**
- [ ] Implementar retry com backoff exponencial
- [ ] Máximo de 3 tentativas por mensagem
- [ ] Salvar histórico de tentativas
- [ ] Diferenciar erros temporários (retry) vs permanentes (skip)

**Erros que devem fazer retry:**
- `131047`: Rate limit (esperar e tentar de novo)
- `timeout`: Problema de rede
- `500`: Erro interno da Meta

**Erros que NÃO devem fazer retry:**
- `131031`: Número não está no WhatsApp
- `131056`: Número inválido
- `131051`: Template não aprovado

**Implementação sugerida:**
```javascript
async function enviarComRetry(telefone, template, maxTentativas = 3) {
  for (let i = 0; i < maxTentativas; i++) {
    const resultado = await whatsapp.enviarTemplate(...);
    
    if (resultado.sucesso) return resultado;
    
    if (!deveRetentar(resultado.codigoErro)) {
      return resultado; // Erro permanente
    }
    
    // Backoff: 2s, 4s, 8s
    await sleep(Math.pow(2, i) * 1000);
  }
}
```

### 3. Rate Limiting na API
**Prioridade:** 🔴 Alta  
**Esforço:** 1 dia

**O que fazer:**
- [ ] Instalar `express-rate-limit`
- [ ] Limitar uploads: 10/minuto por IP
- [ ] Limitar disparos: 5/minuto por IP
- [ ] Limitar consultas: 100/minuto por IP

**Implementação:**
```bash
npm install express-rate-limit
```

```javascript
const rateLimit = require('express-rate-limit');

const uploadLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minuto
  max: 10
});

app.post('/upload', uploadLimiter, ...);
```

**Por que é crítico:**
- API pública sem proteção
- Pode sofrer abuso/spam
- Cloudinary tem limite de uploads

---

## ⚡ Importante (Fazer em 1-2 meses)

### 4. Migração para Postgres
**Prioridade:** 🟡 Média  
**Esforço:** 2-3 dias

**Quando fazer:**
- Mais de 100k mensagens no banco
- Mais de 50 clientes ativos
- Necessidade de replica/backup automático

**O que fazer:**
- [ ] Configurar Postgres no Railway
- [ ] Migrar schema (SQL é compatível)
- [ ] Dump dados SQLite → Postgres
- [ ] Testar queries
- [ ] Deploy gradual (canary)

**Ferramenta sugerida:**
```bash
npm install pg
# OU manter sqlite3 + adicionar pg (suporte a ambos)
```

### 5. Queue System (Bull/BullMQ)
**Prioridade:** 🟡 Média  
**Esforço:** 3-4 dias

**Quando fazer:**
- Campanhas > 10k mensagens
- Necessidade de pausar/retomar
- Múltiplos workers

**O que fazer:**
- [ ] Instalar Redis (Railway add-on)
- [ ] Configurar BullMQ
- [ ] Criar queue `disparos`
- [ ] Worker para processar
- [ ] Dashboard Bull Board

**Implementação:**
```bash
npm install bullmq ioredis
```

```javascript
// Producer
await disparosQueue.add('enviar', {
  campanhaId,
  mensagem,
  telefone
});

// Worker
disparosQueue.process('enviar', async (job) => {
  await whatsapp.enviarTemplate(...);
});
```

### 6. Structured Logging
**Prioridade:** 🟡 Média  
**Esforço:** 1-2 dias

**O que fazer:**
- [ ] Substituir `console.log` por Winston/Pino
- [ ] Logs em JSON estruturado
- [ ] Níveis: debug, info, warn, error
- [ ] Contexto (userId, campanhaId, etc)
- [ ] Integração com Datadog/Logtail

**Implementação:**
```bash
npm install winston
```

```javascript
const logger = winston.createLogger({
  format: winston.format.json(),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: 'app.log' })
  ]
});

logger.info('Template enviado', {
  campanhaId,
  telefone,
  template,
  messageId
});
```

### 7. Autenticação na API
**Prioridade:** 🟡 Média  
**Esforço:** 2 dias

**O que fazer:**
- [ ] JWT para autenticação
- [ ] Login de operadores
- [ ] Permissões por cliente
- [ ] API keys para integrações

**Endpoints protegidos:**
- `/disparar` (só operador autenticado)
- `/clientes` (CRUD só admin)
- `/campanhas` (filtrado por permissão)

**Implementação:**
```bash
npm install jsonwebtoken bcrypt
```

---

## 💡 Melhorias de UX (Fazer quando tiver tempo)

### 8. Dashboard de Métricas
**Prioridade:** 🟢 Baixa  
**Esforço:** 3-4 dias

**O que fazer:**
- [ ] Página de dashboard
- [ ] Gráficos (Chart.js ou Recharts)
- [ ] Métricas agregadas por período
- [ ] Taxa de resposta por template
- [ ] Comparação entre campanhas

**Métricas úteis:**
- Taxa de entrega (enviados/total)
- Taxa de erro por tipo
- Taxa de resposta por horário
- Performance por cliente

### 9. Agendamento de Campanhas
**Prioridade:** 🟢 Baixa  
**Esforço:** 2-3 dias

**O que fazer:**
- [ ] Campo `data_agendamento` em campanhas
- [ ] Cron job para processar agendadas
- [ ] Interface para agendar
- [ ] Cancelar campanhas agendadas

**Implementação:**
```bash
npm install node-cron
```

```javascript
cron.schedule('*/5 * * * *', async () => {
  const agendadas = await buscarCampanhasAgendadas();
  
  for (const campanha of agendadas) {
    if (campanha.data_agendamento <= new Date()) {
      await processarDisparos(campanha.id);
    }
  }
});
```

### 10. Export de Relatórios
**Prioridade:** 🟢 Baixa  
**Esforço:** 1-2 dias

**O que fazer:**
- [ ] Export CSV de campanhas
- [ ] Export CSV de mensagens
- [ ] Export Excel com formatação
- [ ] PDF de relatório executivo

**Bibliotecas úteis:**
```bash
npm install json2csv xlsx pdfkit
```

### 11. Upload de Múltiplas Mídias
**Prioridade:** 🟢 Baixa  
**Esforço:** 2 dias

**O que fazer:**
- [ ] Upload de várias imagens
- [ ] Galeria de mídias por cliente
- [ ] Reusar mídias em campanhas
- [ ] Preview antes de selecionar

### 12. Validação de CSV Avançada
**Prioridade:** 🟢 Baixa  
**Esforço:** 1 dia

**O que fazer:**
- [ ] Validar formato de telefone
- [ ] Detectar duplicatas
- [ ] Sugerir mapeamento de colunas
- [ ] Preview com highlighting de erros

---

## 🔧 Refatorações Técnicas

### 13. Separar Routes em Arquivos
**Prioridade:** 🟢 Baixa  
**Esforço:** 1 dia

**O que fazer:**
```
routes/
├── clientes.js
├── campanhas.js
├── webhook.js
└── upload.js
```

### 14. Adicionar TypeScript
**Prioridade:** 🟢 Baixa  
**Esforço:** 3-5 dias

**Benefícios:**
- Type safety
- Melhor autocomplete
- Documentação inline

**Contra:**
- Curva de aprendizado
- Build step adicional

### 15. Containerização (Docker)
**Prioridade:** 🟢 Baixa  
**Esforço:** 1-2 dias

**O que fazer:**
- [ ] Criar Dockerfile
- [ ] Docker Compose para dev local
- [ ] Multi-stage build
- [ ] .dockerignore

**Benefícios:**
- Ambiente consistente
- Deploy em qualquer cloud
- Escala horizontal fácil

---

## 🐛 Bugs Conhecidos

### 16. Webhook Pode Processar Duplicado
**Severidade:** 🟡 Média

**Problema:** Se Meta enviar mesmo webhook 2x, processa 2x

**Solução:**
- [ ] Adicionar `message_id` único
- [ ] Verificar se já processou antes
- [ ] Idempotência

### 17. Sem Tratamento de Arquivo Grande
**Severidade:** 🟢 Baixa

**Problema:** Upload de CSV muito grande (>10MB) pode falhar

**Solução:**
- [ ] Limitar tamanho (multer config)
- [ ] Processar em chunks
- [ ] Feedback de progresso

---

## 📊 Priorização Sugerida

### Semana 1-2 (Novo Dev)
1. Adicionar testes básicos (#1)
2. Implementar retry logic (#2)
3. Adicionar rate limiting (#3)

### Mês 1
4. Structured logging (#6)
5. Separar routes (#13)

### Mês 2-3 (Se escalar)
6. Migração Postgres (#4)
7. Queue system (#5)
8. Autenticação (#7)

### Backlog
- Dashboard (#8)
- Agendamento (#9)
- Melhorias UX (#10-12)
- TypeScript (#14)
- Docker (#15)

---

## 📝 Como Contribuir

Ao pegar uma task:
1. Criar branch: `feat/nome-da-feature`
2. Implementar
3. Adicionar testes
4. Atualizar este TODO
5. PR para main

---

**Última atualização:** Dezembro 2025