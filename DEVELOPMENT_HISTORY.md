# Histórico de Desenvolvimento

Contexto, decisões técnicas e evolução do MVP Disparador WhatsApp.

## 🎯 Contexto de Negócio

### Problema Inicial
Franquias de varejo (Nike, Adidas, etc) possuem bases grandes de clientes inativos. O custo de reativar esses clientes via canais tradicionais (ligação, SMS) é alto e a taxa de conversão baixa.

### Solução Proposta
Sistema de disparo em massa via WhatsApp que:
- Personaliza mensagens por cliente
- Usa templates aprovados pela Meta
- Permite envio de imagens/PDFs promocionais
- Recebe e responde automaticamente às interações
- Rastreia métricas de performance

### Modelo de Negócio
- **Multi-tenant:** Cada franquia é um cliente
- **Fee por disparo:** Cobrança por mensagem enviada
- **Setup inicial:** Cadastro de cliente + templates

## 📅 Evolução do Sistema

### Fase 1: MVP Básico (Semana 1)

**Objetivo:** Validar envio de mensagens via Meta API

**Implementado:**
- ✅ Upload de CSV
- ✅ Parse de dados com detecção automática de separador (`,` ou `;`)
- ✅ Envio de templates via Meta WhatsApp API
- ✅ Banco SQLite com tabelas básicas
- ✅ Interface web simples
- ✅ Deploy no Railway

**Decisões técnicas:**

**Por que SQLite?**
- Zero configuração
- Arquivo único (fácil backup)
- Adequado para MVP (< 100k registros)
- Migração simples para Postgres depois

**Por que Railway?**
- Deploy automático via GitHub
- Free tier generoso
- Logs em tempo real
- Variáveis de ambiente fáceis

**Desafio:** Timeout em disparos grandes
- Railway desconecta após 30s
- Disparar 100 mensagens leva ~100s (1s delay entre cada)
- **Solução:** Processamento em background com resposta imediata

### Fase 2: Webhook e Tréplica Automática (Semana 2)

**Objetivo:** Receber respostas e automatizar follow-up

**Implementado:**
- ✅ Webhook POST para receber notificações da Meta
- ✅ Webhook GET para verificação da Meta
- ✅ Processamento de respostas de clientes
- ✅ Tréplica automática (texto simples, dentro de 24h)
- ✅ Regra de 1 tréplica por 24h por cliente
- ✅ Logs de webhook para debug

**Decisões técnicas:**

**Por que texto simples na tréplica?**
- Meta permite texto livre dentro de 24h após cliente responder
- Não precisa template aprovado
- Resposta instantânea

**Por que limitar a 1 tréplica/24h?**
- Evitar spam
- Conformidade com políticas Meta
- Melhor experiência do cliente

**Desafio 1: Normalização de telefones**
- Meta envia: `5521979669947` (com país)
- Banco tem: `21979669947` (sem país)
- OU: `2179669947` (sem o 9 do celular)

**Solução:** Busca com múltiplas variações
```javascript
// Gera todas combinações possíveis:
// Com/sem 55, com/sem 9, etc
const variacoes = [
  telefone,
  semPrefixo55,
  comPrefixo55,
  semDigito9,
  comDigito9,
  // ...
];
```

**Desafio 2: Formato do webhook da Meta**
- Estrutura aninhada complexa
- Vários tipos de notificação (message, status, etc)
- **Solução:** Parser específico que extrai apenas mensagens de texto recebidas

### Fase 3: Upload de Mídia (Semana 3)

**Objetivo:** Enviar imagens e PDFs promocionais

**Implementado:**
- ✅ Integração com Cloudinary
- ✅ Upload de imagens via interface
- ✅ Upload de PDFs via interface
- ✅ URL pública gerada automaticamente
- ✅ Mesma mídia enviada para todos (economia de storage)
- ✅ Suporte a header de template (image/document)

**Decisões técnicas:**

**Por que Cloudinary?**
- Meta exige URLs públicas (não aceita arquivos diretos)
- Free tier: 25GB storage + 25k transformações/mês
- CDN global (baixa latência)
- Upload via stream (não salva em disco)
- Transformações automáticas (resize, otimização)

**Alternativas consideradas:**
- AWS S3: Mais complexo, requer configuração IAM
- ImgBB: Simples mas menos confiável
- Google Drive: Não é CDN, pode ter rate limit

**Arquitetura escolhida:**
```
1. Usuário faz upload → Buffer em memória
2. Stream para Cloudinary
3. Cloudinary retorna URL
4. URL adicionada a TODOS os registros do CSV
5. Meta baixa imagem dessa URL ao enviar
```

**Desafio:** Template com header dinâmico
- Não basta criar template com imagem fixa
- Meta exige URL ou Media ID no momento do envio
- **Solução:** Montar componente header dinamicamente:

```javascript
components: [
  {
    type: 'header',
    parameters: [{ 
      type: 'image', 
      image: { link: urlCloudinary } 
    }]
  },
  {
    type: 'body',
    parameters: [...]
  }
]
```

### Fase 4: Multi-tenant (Semana 4)

**Objetivo:** Suportar múltiplos clientes/franquias

**Implementado:**
- ✅ Tabela `clientes` no banco
- ✅ Credenciais por cliente (Phone ID + Token)
- ✅ Dropdown de seleção na interface
- ✅ Auto-preenchimento de credenciais
- ✅ Campanhas vinculadas a clientes
- ✅ Estatísticas por cliente
- ✅ CRUD completo de clientes via API

**Decisões técnicas:**

**Por que Phone Number ID por cliente?**
- Cada franquia tem seu próprio número WhatsApp Business
- Mensagens saem do número da franquia (não de um pool)
- Melhor para branding e confiança

**Token opcional por cliente:**
- Permite clientes com contas Meta próprias
- Fallback para token padrão se não tiver
- Ordem: Token cliente > Token padrão > Erro

**Soft delete:**
- Clientes não são apagados fisicamente
- Campo `ativo` (0 ou 1)
- Preserva histórico de campanhas

**Rastreabilidade:**
```
Cliente → Campanhas → Mensagens
    ↓
Estatísticas agregadas
```

## 🔧 Decisões Arquiteturais Importantes

### 1. Banco de Dados: SQLite

**Escolhido porque:**
- ✅ Zero configuração
- ✅ Arquivo único portável
- ✅ Rápido para < 100k registros
- ✅ ACID compliant
- ✅ Sem custo de hosting

**Limitações conhecidas:**
- ❌ Não suporta alta concorrência de escrita
- ❌ Arquivo único (sem replicação nativa)
- ❌ Backup manual

**Quando migrar:**
- Mais de 100k mensagens
- Mais de 50 clientes simultâneos
- Necessidade de replica
- **Migração:** SQL dump → Postgres import (trivial)

### 2. Processamento Assíncrono Simples

**Escolhido:**
```javascript
res.json({ campanhaId });
processarDisparos(campanhaId, ...);  // Sem await
```

**Alternativas consideradas:**
- Bull/BullMQ (queue system)
- Worker threads
- Child processes

**Por que a solução simples?**
- ✅ Funciona para volume atual (< 1000 msgs/campanha)
- ✅ Zero dependências extras
- ✅ Fácil de debugar
- ✅ Logs lineares

**Quando migrar:**
- Volume > 10k mensagens/campanha
- Necessidade de retry automático
- Múltiplos workers

### 3. Integração com Meta: Axios

**Escolhido:** Axios direto (sem SDK oficial)

**Por que não usar SDK oficial da Meta?**
- SDK JavaScript é voltado para frontend
- SDK Node não tem todas features
- Axios dá controle total sobre requests
- Mais fácil debugar erros

**Wrapper próprio (`whatsapp.js`):**
```javascript
module.exports = {
  enviarTemplate,
  enviarTexto,
  formatarTelefone
};
```

Benefícios:
- Centraliza lógica Meta
- Mapeamento de erros customizado
- Fácil mockar em testes
- Migrations futuras facilitadas

### 4. Interface: HTML Vanilla

**Escolhido:** HTML + JavaScript vanilla (sem framework)

**Por que não React/Vue?**
- ✅ Ferramenta interna (não precisa ser "bonita")
- ✅ Zero build process
- ✅ Carrega instantaneamente
- ✅ Fácil de entender para qualquer dev

**Quando migrar:**
- Interface fica muito complexa
- Múltiplas views/rotas
- Necessidade de estado global
- **Migração fácil:** Backend já é API REST

## 🐛 Problemas Resolvidos

### 1. Timeout no Railway

**Problema:**
```
Erro 502 - Application failed to respond
```

**Causa:** Disparo síncrono de 100 msgs leva 100s, Railway timeout aos 30s

**Soluções tentadas:**
1. ❌ Aumentar timeout → Impossível no Railway free tier
2. ❌ Reduzir delay entre msgs → Rate limit da Meta
3. ✅ Processamento em background

**Solução final:**
```javascript
// Criar campanha
const campanhaId = criarCampanha();

// Responder IMEDIATAMENTE
res.json({ campanhaId, status: 'processando' });

// Processar depois
processarDisparos(campanhaId);  // Sem await!
```

### 2. Normalização de Telefones

**Problema:** Webhook recebe `555189250478`, banco tem `51989250478`

**Causa:** Formatos diferentes:
- CSV pode ter: `51989250478` (DDD + 9 + número)
- Webhook pode ter: `555189250478` (País + DDD + 8 dígitos SEM o 9)

**Solução:** Gerar TODAS variações possíveis
```javascript
const variacoes = [];

// Original
variacoes.push(telefone);

// Sem/com código país (55)
if (telefone.startsWith('55')) {
  variacoes.push(telefone.substring(2));
} else {
  variacoes.push('55' + telefone);
}

// Com/sem dígito 9
// DDD + 9 + 8 dígitos (11 total)
// DDD + 8 dígitos (10 total)
// ... lógica para todas combinações

// Buscar com OR
WHERE (telefone = ? OR telefone = ? OR ...)
```

### 3. Tréplica Duplicada

**Problema:** Cliente responde 2x, recebe 2 tréplicas

**Solução:**
```sql
SELECT * FROM mensagens 
WHERE telefone = ? 
AND resposta_automatica_enviada = 1 
AND data_resposta_automatica > (NOW - 24h)
```

Se encontrar, pula tréplica.

### 4. CSV com Separadores Variados

**Problema:** Clientes enviam CSV com `,` ou `;`

**Solução:** Detecção automática
```javascript
const primeiraLinha = csvContent.split('\n')[0];
const separador = primeiraLinha.includes(';') ? ';' : ',';
```

## 🔮 Lições Aprendidas

### 1. Meta WhatsApp API é Restritiva

**Aprendizado:**
- Modo DEV tem allow list (só envia para números cadastrados)
- Templates precisam aprovação (1-2 dias)
- Rate limits agressivos (mesmo em prod)
- Erros nem sempre são claros

**Recomendação:**
- Sempre testar em DEV primeiro
- Manter templates simples
- Ter retry logic
- Logar TUDO

### 2. SQLite é Suficiente (por enquanto)

**Aprendizado:**
- Não precisa Postgres no início
- Performance excelente até 100k registros
- Backup = copiar arquivo
- Migrations = SQL puro

**Quando NÃO usar SQLite:**
- Alta concorrência de escrita
- Necessidade de replicação
- Múltiplos servidores

### 3. Simplicidade > Engenharia Prematura

**Aprendizado:**
- Processamento simples funcionou
- HTML vanilla foi suficiente
- Axios > SDK complexo

**Quando adicionar complexidade:**
- Quando dor atual é clara
- Quando solução simples já foi tentada
- Quando benefício compensa custo

### 4. Logs São Salvadores

**Aprendizado:**
- Console.log com emojis ajuda muito
- Salvar webhooks no banco = debugging fácil
- Railway logs são bons, mas efêmeros

**Melhoria futura:**
- Structured logging (Winston/Pino)
- Log aggregation (Datadog/Logtail)

## 🎓 Contexto para Novo Desenvolvedor

### O Que Funciona Bem
✅ Arquitetura simples e direta
✅ Código organizado em 3 arquivos principais
✅ Deploy automático funcionando
✅ Integrações estáveis (Meta, Cloudinary)

### O Que Precisa Atenção
⚠️ SQLite tem limite de escala
⚠️ Sem testes automatizados
⚠️ Sem retry em falhas
⚠️ Sem rate limiting na API

### Próximos Passos Críticos
1. Adicionar testes (Jest)
2. Implementar retry em envios
3. Adicionar rate limiting
4. Melhorar logs (structured)

### Referências Úteis
- Meta Docs: https://developers.facebook.com/docs/whatsapp
- Cloudinary Docs: https://cloudinary.com/documentation
- SQLite Docs: https://www.sqlite.org/docs.html

---

**Última atualização:** Dezembro 2025  
**Desenvolvido por:** Pedro Castro  
**Assistido por:** Claude (Anthropic)