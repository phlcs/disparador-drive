// Railway deploy fix - force reinstall dependencies
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const stream = require('stream');
const crypto = require('crypto');
const db = require('./database');
const whatsapp = require('./whatsapp');
const priorizacaoService = require('./priorizacao/priorizacao.service');
const priorizacaoUtils = require('./priorizacao/priorizacao.utils');
const fila = require('./fila');

const app = express();
const port = process.env.PORT || 3000;

// Iniciar workers da fila em background
console.log('🚀 Inicializando sistema de fila de trabalho...');
setTimeout(() => {
  fila.iniciarWorkers();
  console.log('✅ Sistema de fila inicializado');
}, 2000); // Espera 2s para garantir que o banco inicializou

// ========== SISTEMA DE AUTENTICAÇÃO ==========
// Armazenamento de sessões ativas em memória
const activeSessions = new Map();

// Gerar token único e seguro
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Criar nova sessão
function createSession(username) {
  const token = generateToken();
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 horas

  activeSessions.set(token, {
    username,
    createdAt: Date.now(),
    expiresAt
  });

  return { token, expiresAt };
}

// Validar se token é válido e não expirou
function isValidToken(token) {
  if (!token) return false;

  const session = activeSessions.get(token);
  if (!session) return false;

  // Verificar se expirou
  if (Date.now() > session.expiresAt) {
    activeSessions.delete(token);
    return false;
  }

  return true;
}

// Invalidar token (logout)
function revokeToken(token) {
  activeSessions.delete(token);
}

// Middleware de autenticação
function requireAuth(req, res, next) {
  // Rotas públicas (não requerem autenticação)
  const publicPaths = ['/', '/index.html', '/login', '/login.html', '/health', '/webhook'];

  if (publicPaths.includes(req.path)) {
    return next();
  }

  // Pegar token do header Authorization
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.substring(7)
    : null;

  // Validar token
  if (!isValidToken(token)) {
    // Detectar se é requisição de API (começa com /api, /clientes, /campanhas, etc)
    // ou se tem header Authorization (mesmo inválido)
    const isApiRequest = authHeader ||
                         req.path.startsWith('/api') ||
                         req.path.startsWith('/clientes') ||
                         req.path.startsWith('/campanhas') ||
                         req.path.startsWith('/mensagens') ||
                         req.path.startsWith('/webhook') ||
                         req.path.startsWith('/priorizacao') ||
                         req.path.startsWith('/logout');

    if (isApiRequest) {
      // Para requisições API, retornar erro JSON
      return res.status(401).json({ error: 'Não autorizado. Token inválido ou expirado.' });
    } else {
      // Para requisições de páginas HTML, redirecionar para login
      return res.redirect('/login.html');
    }
  }

  // Token válido, permitir acesso
  next();
}

// ========== HANDLERS GLOBAIS DE ERRO ==========
// Capturar promises rejeitadas não tratadas (evita SIGTERM)
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ UNHANDLED PROMISE REJECTION:');
  console.error('Reason:', reason);
  console.error('Promise:', promise);
  console.error('Stack:', reason?.stack);
  // NÃO fazer process.exit() - deixar servidor continuar
});

// Capturar exceções não tratadas
process.on('uncaughtException', (error) => {
  console.error('❌ UNCAUGHT EXCEPTION:');
  console.error('Error:', error);
  console.error('Stack:', error.stack);
  // NÃO fazer process.exit() - deixar servidor continuar
});

// Handler para SIGTERM (shutdown graceful)
process.on('SIGTERM', () => {
  console.log('⚠️ SIGTERM recebido - fazendo shutdown graceful...');
  // Aqui você pode fechar conexões, etc
  setTimeout(() => {
    console.log('✅ Shutdown completo');
    process.exit(0);
  }, 1000);
});

// Configuração do multer (upload em memória)
const upload = multer({ storage: multer.memoryStorage() });

// Middleware para aceitar JSON no body
app.use(express.json());

// Servir arquivos estáticos da pasta public
app.use(express.static('public'));

// ========== EMBEDDED SIGNUP (ROTAS PÚBLICAS) ==========
const axios = require('axios');
const GRAPH_API_URL = 'https://graph.facebook.com/v21.0';
const META_BUSINESS_ID = '511606801751710';

// Rate limiting in-memory para embedded signup
const signupRateLimit = new Map();
function checkSignupRateLimit(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000; // 10 minutos
  const maxRequests = 5;

  const requests = signupRateLimit.get(ip) || [];
  const recent = requests.filter(t => now - t < windowMs);
  signupRateLimit.set(ip, recent);

  if (recent.length >= maxRequests) return false;
  recent.push(now);
  signupRateLimit.set(ip, recent);
  return true;
}

// Retorna config pública (App ID e Config ID não são secrets)
app.get('/api/embedded-signup/config', (req, res) => {
  const appId = process.env.META_APP_ID;
  const configId = process.env.META_CONFIG_ID;

  if (!appId || !configId) {
    return res.status(500).json({ error: 'Embedded Signup não configurado no servidor' });
  }

  res.json({ appId, configId });
});

// Processa o signup: troca code por token, cria cliente
app.post('/api/embedded-signup', async (req, res) => {
  const clientIp = req.ip || req.connection.remoteAddress;
  if (!checkSignupRateLimit(clientIp)) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
  }

  const { code, nome, email, contato_loja, phone_number_id, waba_id } = req.body;

  // Validação
  if (!code) {
    return res.status(400).json({ error: 'Código de autorização é obrigatório' });
  }
  if (!nome || nome.trim() === '') {
    return res.status(400).json({ error: 'Nome da empresa é obrigatório' });
  }
  if (!contato_loja || contato_loja.trim() === '') {
    return res.status(400).json({ error: 'WhatsApp de contato é obrigatório' });
  }

  try {
    console.log('🔗 Embedded Signup: Iniciando troca de código por token...');

    // 1. Trocar code por user access token
    const tokenResponse = await axios.get(`${GRAPH_API_URL}/oauth/access_token`, {
      params: {
        client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET,
        code: code
      }
    });

    const userToken = tokenResponse.data.access_token;
    if (!userToken) {
      console.error('❌ Embedded Signup: Token não retornado pela Meta');
      return res.status(400).json({ error: 'Falha ao obter token da Meta. Tente novamente.' });
    }
    console.log('✅ Embedded Signup: User token obtido');

    // 2. Converter para System User Token (permanente)
    let systemToken = userToken;
    try {
      const appsecretProof = crypto.createHmac('sha256', process.env.META_APP_SECRET)
        .update(userToken)
        .digest('hex');

      const sysTokenResponse = await axios.post(
        `${GRAPH_API_URL}/${META_BUSINESS_ID}/system_user_access_tokens`,
        {
          business_app: process.env.META_APP_ID,
          appsecret_proof: appsecretProof,
          scope: 'whatsapp_business_management,whatsapp_business_messaging',
          set_token_expires_in_60_days: false,
          access_token: userToken
        }
      );

      if (sysTokenResponse.data.access_token) {
        systemToken = sysTokenResponse.data.access_token;
        console.log('✅ Embedded Signup: System User Token criado');
      }
    } catch (sysErr) {
      console.error('⚠️ Embedded Signup: Falha ao converter para System User Token, usando user token:', sysErr.response?.data || sysErr.message);
      // Continua com o user token (funcional, mas expira em ~60 dias)
    }

    // 3. Buscar phone_number_id se não veio do frontend
    let finalPhoneNumberId = phone_number_id;
    let finalWabaId = waba_id;

    if (!finalPhoneNumberId && finalWabaId) {
      try {
        const phonesResponse = await axios.get(
          `${GRAPH_API_URL}/${finalWabaId}/phone_numbers`,
          { params: { access_token: systemToken } }
        );
        if (phonesResponse.data.data && phonesResponse.data.data.length > 0) {
          finalPhoneNumberId = phonesResponse.data.data[0].id;
          console.log(`✅ Embedded Signup: Phone Number ID obtido via API: ${finalPhoneNumberId}`);
        }
      } catch (phoneErr) {
        console.error('⚠️ Embedded Signup: Falha ao buscar phone_number_id:', phoneErr.response?.data || phoneErr.message);
      }
    }

    if (!finalPhoneNumberId) {
      return res.status(400).json({ error: 'Não foi possível obter o Phone Number ID. Tente novamente.' });
    }

    // 4. Inscrever WABA no webhook do app
    if (finalWabaId) {
      try {
        await axios.post(
          `${GRAPH_API_URL}/${finalWabaId}/subscribed_apps`,
          {},
          { params: { access_token: systemToken } }
        );
        console.log(`✅ Embedded Signup: WABA ${finalWabaId} inscrito no webhook`);
      } catch (webhookErr) {
        console.error('⚠️ Embedded Signup: Falha ao inscrever WABA no webhook:', webhookErr.response?.data || webhookErr.message);
      }
    }

    // 5. Verificar duplicidade e criar/atualizar cliente
    db.get(
      'SELECT id FROM clientes WHERE phone_number_id = ?',
      [finalPhoneNumberId],
      function(err, existing) {
        if (err) {
          console.error('❌ Embedded Signup: Erro ao verificar duplicidade:', err);
          return res.status(500).json({ error: 'Erro interno ao processar cadastro' });
        }

        if (existing) {
          // Atualizar cliente existente
          db.run(
            `UPDATE clientes SET nome = ?, token = ?, email = ?, contato_loja = ?, waba_id = ?, ativo = 1 WHERE id = ?`,
            [nome.trim(), systemToken, email || null, contato_loja.trim(), finalWabaId || null, existing.id],
            function(updateErr) {
              if (updateErr) {
                console.error('❌ Embedded Signup: Erro ao atualizar cliente:', updateErr);
                return res.status(500).json({ error: 'Erro ao atualizar cadastro' });
              }
              console.log(`✅ Embedded Signup: Cliente atualizado (ID: ${existing.id})`);
              res.json({ sucesso: true, clienteId: existing.id, mensagem: 'WhatsApp conectado com sucesso! Seu cadastro foi atualizado.' });
            }
          );
        } else {
          // Criar novo cliente
          db.run(
            `INSERT INTO clientes (nome, phone_number_id, waba_id, token, email, contato_loja, ativo, data_criacao)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [nome.trim(), finalPhoneNumberId, finalWabaId || null, systemToken, email || null, contato_loja.trim(), 1, new Date().toISOString()],
            function(insertErr) {
              if (insertErr) {
                console.error('❌ Embedded Signup: Erro ao criar cliente:', insertErr);
                return res.status(500).json({ error: 'Erro ao criar cadastro' });
              }
              console.log(`✅ Embedded Signup: Novo cliente criado (ID: ${this.lastID})`);
              res.json({ sucesso: true, clienteId: this.lastID, mensagem: 'WhatsApp conectado com sucesso! Seu cadastro foi criado.' });
            }
          );
        }
      }
    );

  } catch (error) {
    console.error('❌ Embedded Signup: Erro geral:', error.response?.data || error.message);
    const metaError = error.response?.data?.error?.message;
    res.status(500).json({
      error: metaError || 'Erro ao processar cadastro. Tente novamente.'
    });
  }
});

// ========== APLICAR MIDDLEWARE DE AUTENTICAÇÃO ==========
// IMPORTANTE: Aplicado APÓS express.static para permitir acesso ao login.html
app.use(requireAuth);

// ========== FUNÇÃO AUXILIAR: CALCULAR STATUS REAL DA CAMPANHA ==========
function calcularStatusCampanha(campanha) {
  const total = campanha.total_mensagens || 0;
  const enviados = campanha.enviados || 0;
  const erros = campanha.erros || 0;
  const higienizados = campanha.higienizados || 0;
  const processados = enviados + erros + higienizados;

  if (total > 0 && processados >= total) {
    return 'concluida';
  }

  return campanha.status || 'em_andamento';
}

// ========== ENDPOINTS DE AUTENTICAÇÃO ==========

// POST /login - Autenticar usuário
app.post('/login', express.json(), (req, res) => {
  const { username, password } = req.body;

  // Validar campos obrigatórios
  if (!username || !password) {
    return res.status(400).json({
      success: false,
      error: 'Usuário e senha são obrigatórios'
    });
  }

  // Verificar credenciais
  const validUsername = process.env.ADMIN_USERNAME || 'admin';
  const validPassword = process.env.ADMIN_PASSWORD || 'admin123';

  if (username !== validUsername || password !== validPassword) {
    return res.status(401).json({
      success: false,
      error: 'Usuário ou senha incorretos'
    });
  }

  // Criar sessão e retornar token
  const { token, expiresAt } = createSession(username);

  res.json({
    success: true,
    token,
    username,
    expiresAt
  });

  console.log(`✅ Login bem-sucedido: ${username} (token: ${token.substring(0, 8)}...)`);
});

// POST /logout - Encerrar sessão
app.post('/logout', express.json(), (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.substring(7)
    : null;

  if (token) {
    revokeToken(token);
    console.log(`👋 Logout realizado (token: ${token.substring(0, 8)}...)`);
  }

  res.json({ success: true, message: 'Logout realizado com sucesso' });
});

// GET /health - Endpoint público para verificar saúde do servidor
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ========== ENDPOINTS DE CONTROLE DA FILA ==========

// GET /fila/status - Obter status da fila
app.get('/fila/status', async (req, res) => {
  try {
    const status = await fila.obterStatusFila();
    res.json(status);
  } catch (error) {
    console.error('Erro ao obter status da fila:', error);
    res.status(500).json({ error: 'Erro ao obter status da fila' });
  }
});

// POST /fila/pausar - Pausar fila manualmente
app.post('/fila/pausar', express.json(), async (req, res) => {
  try {
    const { motivo } = req.body;
    await fila.pausarFila(motivo || 'PAUSA_MANUAL');
    res.json({
      sucesso: true,
      mensagem: 'Fila pausada com sucesso'
    });
  } catch (error) {
    console.error('Erro ao pausar fila:', error);
    res.status(500).json({ error: 'Erro ao pausar fila' });
  }
});

// POST /fila/retomar - Retomar fila
app.post('/fila/retomar', express.json(), async (req, res) => {
  try {
    const { confirmacao } = req.body;

    if (confirmacao !== 'PROBLEMA_RESOLVIDO') {
      return res.status(400).json({
        error: 'Confirmação necessária',
        mensagem: 'Envie { "confirmacao": "PROBLEMA_RESOLVIDO" } para retomar a fila'
      });
    }

    await fila.retomarFila();
    res.json({
      sucesso: true,
      mensagem: 'Fila retomada com sucesso'
    });
  } catch (error) {
    console.error('Erro ao retomar fila:', error);
    res.status(500).json({ error: 'Erro ao retomar fila' });
  }
});

// GET /fila/estatisticas/:campanhaId - Estatísticas de uma campanha específica
app.get('/fila/estatisticas/:campanhaId', async (req, res) => {
  try {
    const { campanhaId } = req.params;
    const stats = await fila.obterEstatisticasCampanha(campanhaId);
    res.json(stats);
  } catch (error) {
    console.error('Erro ao obter estatísticas:', error);
    res.status(500).json({ error: 'Erro ao obter estatísticas' });
  }
});

// ========== FUNÇÕES HELPER: OPT-OUT/OPT-IN ==========

// Normalizar telefone para formato padrão com 55 (consistente com fila.js)
function normalizarTelefone(telefone) {
  let numeros = telefone.replace(/\D/g, '');

  if (numeros.length === 13 && numeros.startsWith('55')) {
    return numeros;
  }

  if (numeros.length === 11 && !numeros.startsWith('55')) {
    return '55' + numeros;
  }

  if (numeros.length === 10 && !numeros.startsWith('55')) {
    return '55' + numeros;
  }

  return numeros;
}

// Detectar palavra de opt-out (case-insensitive, remove acentos)
function detectarOptOut(texto) {
  const normalizado = texto
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  return normalizado === 'SAIR';
}

// Detectar palavra de opt-in (case-insensitive, remove acentos)
function detectarOptIn(texto) {
  const normalizado = texto
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  return normalizado === 'VOLTAR';
}

// Registrar opt-out no banco
async function registrarOptOut(telefone, clienteId, nomeCliente) {
  const telefoneNormalizado = normalizarTelefone(telefone);
  const timestamp = new Date().toISOString();

  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO opt_outs (telefone, nome_cliente, cliente_id, data_optout, ativo)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(telefone, cliente_id) DO UPDATE SET ativo = 1, data_optout = ?`,
      [telefoneNormalizado, nomeCliente, clienteId, timestamp, timestamp],
      function(err) {
        if (err) {
          console.error('❌ Erro ao registrar opt-out:', err);
          reject(err);
        } else {
          console.log(`✅ Opt-out registrado: ${telefoneNormalizado} (Cliente ID: ${clienteId})`);
          resolve(this.lastID);
        }
      }
    );
  });
}

// Reativar cliente (opt-in)
async function reativarCliente(telefone, clienteId) {
  const telefoneNormalizado = normalizarTelefone(telefone);
  const timestamp = new Date().toISOString();

  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE opt_outs
       SET ativo = 0, data_reativacao = ?
       WHERE telefone = ? AND cliente_id = ? AND ativo = 1`,
      [timestamp, telefoneNormalizado, clienteId],
      function(err) {
        if (err) {
          console.error('❌ Erro ao reativar cliente:', err);
          reject(err);
        } else {
          console.log(`✅ Cliente reativado: ${telefoneNormalizado} (Cliente ID: ${clienteId})`);
          resolve(this.changes > 0);
        }
      }
    );
  });
}

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', database: 'connected' });
});

// DEBUG - Verificar configuração do banco de dados
app.get('/debug/config', (req, res) => {
  const config = {
    banco_em_uso: process.env.DATABASE_URL ? 'PostgreSQL' : 'SQLite',
    database_url_exists: !!process.env.DATABASE_URL,
    database_url_preview: process.env.DATABASE_URL ?
      process.env.DATABASE_URL.substring(0, 20) + '...' : 'não definida',
    node_env: process.env.NODE_ENV || 'não definido',
    port: process.env.PORT || 'não definido',
    cloudinary_configured: !!process.env.CLOUDINARY_CLOUD_NAME,
    whatsapp_configured: !!process.env.WHATSAPP_TOKEN,
    timestamp: new Date().toISOString()
  };

  res.json(config);
});

// DEBUG - Ver TODOS os clientes direto do banco (sem filtros)
app.get('/debug/clientes-raw', (req, res) => {
  console.log('🔍 DEBUG: Buscando TODOS os clientes direto do banco...');

  db.all('SELECT * FROM clientes ORDER BY id', [], (err, rows) => {
    if (err) {
      console.error('❌ Erro ao buscar clientes:', err);
      return res.status(500).json({ error: err.message, stack: err.stack });
    }

    console.log(`✅ Encontrados ${rows.length} clientes no banco`);
    rows.forEach(c => {
      console.log(`   - ID ${c.id}: ${c.nome} | ativo=${c.ativo} | data_criacao=${c.data_criacao}`);
    });

    res.json({
      total: rows.length,
      clientes: rows,
      banco: process.env.DATABASE_URL ? 'PostgreSQL' : 'SQLite',
      timestamp: new Date().toISOString()
    });
  });
});

// Endpoint original - Upload e leitura de CSV
app.post('/upload', upload.single('file'), (req, res) => {
  console.log('📥 Upload iniciado - Arquivo:', req.file?.originalname, 'Tamanho:', req.file?.size);

  if (!req.file) {
    return res.status(400).json({ error: 'Arquivo não enviado' });
  }

  // Limite de 10MB para evitar timeout
  const MAX_SIZE = 10 * 1024 * 1024; // 10MB
  if (req.file.size > MAX_SIZE) {
    return res.status(413).json({
      error: 'Arquivo muito grande. Máximo: 10MB',
      tamanho: req.file.size,
      limite: MAX_SIZE
    });
  }

  const results = [];
  let headers = [];
  let processamentoIniciado = false;

  // Detectar separador
  const csvContent = req.file.buffer.toString('utf-8');
  const primeiraLinha = csvContent.split('\n')[0];
  const separador = primeiraLinha.includes(';') ? ';' : ',';

  const bufferStream = new stream.PassThrough();
  bufferStream.end(req.file.buffer);

  bufferStream
    .pipe(csv({ separator: separador }))
    .on('headers', (h) => {
      headers = h;
      console.log(`   Headers detectados: ${headers.join(', ')}`);
    })
    .on('data', (data) => {
      results.push(data);
      // Log a cada 1000 linhas
      if (results.length % 1000 === 0) {
        console.log(`   Processadas ${results.length} linhas...`);
      }
    })
    .on('end', () => {
      // ⭐ NÃO usar async aqui! Processar de forma síncrona ou chamar função async separada
      if (processamentoIniciado) return; // Prevenir dupla execução
      processamentoIniciado = true;

      console.log(`✅ CSV parseado: ${results.length} linhas`);

      // Chamar função async separada para não bloquear o stream
      processarUpload(req, res, results, headers, separador).catch(err => {
        console.error('❌ Erro ao processar upload:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Erro ao processar arquivo: ' + err.message });
        }
      });
    })
    .on('error', (err) => {
      console.error('❌ Erro no stream CSV:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erro ao ler CSV: ' + err.message });
      }
    });
});

// Função separada para processar upload (async)
async function processarUpload(req, res, results, headers, separador) {
  try {
    const clienteId = req.body?.clienteId || null;

    // Formatar mensagens
    const todasMensagens = results.map((linha, index) => ({
      id: index + 1,
      dados: linha
    }));

    console.log(`   Total mensagens: ${todasMensagens.length}`);

    // ⭐ FILTRAR OPT-OUTS (se clienteId fornecido)
    let mensagensValidas = [];
    let mensagensHigienizadas = [];

    if (clienteId) {
      console.log(`🧹 Filtrando opt-outs para cliente ID ${clienteId}...`);

      // Extrair todos os telefones e normalizar
      const telefoneMap = new Map();
      const telefonesNormalizados = [];

      for (const msg of todasMensagens) {
        const telefone = msg.dados.telefone || msg.dados.Telefone || msg.dados.TELEFONE;

        if (!telefone) {
          mensagensValidas.push(msg);
          continue;
        }

        const telefoneNormalizado = normalizarTelefone(telefone);
        telefoneMap.set(telefoneNormalizado, msg);
        telefonesNormalizados.push(telefoneNormalizado);
      }

      console.log(`   Telefones únicos: ${telefoneMap.size}`);

      // ⭐ QUERY EM BATCHES (SQLite tem limite de 999 parâmetros)
      if (telefonesNormalizados.length > 0) {
        const BATCH_SIZE = 500;
        const allOptOuts = [];
        const totalBatches = Math.ceil(telefonesNormalizados.length / BATCH_SIZE);

        console.log(`   Processando ${totalBatches} batches de opt-outs...`);

        for (let i = 0; i < telefonesNormalizados.length; i += BATCH_SIZE) {
          const batch = telefonesNormalizados.slice(i, i + BATCH_SIZE);
          const placeholders = batch.map(() => '?').join(',');
          const batchNum = Math.floor(i / BATCH_SIZE) + 1;

          console.log(`   Batch ${batchNum}/${totalBatches}: ${batch.length} telefones`);

          const batchOptOuts = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(new Error('Timeout na query de opt-outs (30s)'));
            }, 30000);

            db.all(
              `SELECT telefone, data_optout FROM opt_outs
               WHERE telefone IN (${placeholders}) AND cliente_id = ? AND ativo = 1`,
              [...batch, clienteId],
              (err, rows) => {
                clearTimeout(timeout);
                if (err) {
                  console.error(`   ❌ Erro batch ${batchNum}:`, err.message);
                  reject(err);
                } else {
                  console.log(`   ✅ Batch ${batchNum}: ${rows?.length || 0} opt-outs encontrados`);
                  resolve(rows || []);
                }
              }
            );
          });

          allOptOuts.push(...batchOptOuts);
        }

        console.log(`   Total opt-outs encontrados: ${allOptOuts.length}`);

        // Criar Set de telefones em opt-out para lookup O(1)
        const optOutSet = new Set(allOptOuts.map(o => o.telefone));
        const optOutMap = new Map(allOptOuts.map(o => [o.telefone, o.data_optout]));

        // Separar válidas e higienizadas
        for (const [telefoneNorm, msg] of telefoneMap) {
          if (optOutSet.has(telefoneNorm)) {
            mensagensHigienizadas.push({
              ...msg,
              motivo: 'opt-out',
              dataOptOut: optOutMap.get(telefoneNorm)
            });
          } else {
            mensagensValidas.push(msg);
          }
        }
      }

      console.log(`✅ Higienização concluída: ${mensagensValidas.length} válidas, ${mensagensHigienizadas.length} higienizadas`);

      res.json({
        headers,
        separadorDetectado: separador,
        totalLinhas: results.length,
        linhasValidas: mensagensValidas.length,
        linhasHigienizadas: mensagensHigienizadas.length,
        amostra: results.slice(0, 5),
        mensagensParaDisparo: mensagensValidas,
        higienizados: mensagensHigienizadas.slice(0, 10)
      });
    } else {
      // Sem clienteId, retorna tudo sem filtrar
      console.log('   Sem clienteId - retornando todas mensagens');
      res.json({
        headers,
        separadorDetectado: separador,
        totalLinhas: results.length,
        amostra: results.slice(0, 5),
        mensagensParaDisparo: todasMensagens
      });
    }
  } catch (error) {
    console.error('❌ Erro fatal em processarUpload:', error);
    throw error; // Será capturado pelo .catch() externo
  }
}

const cloudinary = require('cloudinary').v2;

// Configurar Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Endpoint para upload de mídia (imagem ou PDF)
app.post('/upload-midia', upload.single('arquivo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  }

  try {
    console.log('📤 Iniciando upload para Cloudinary...');
    console.log('   Tipo: ' + req.file.mimetype);
    console.log('   Tamanho: ' + (req.file.size / 1024).toFixed(2) + ' KB');

    // Upload para Cloudinary
    const resultado = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: 'whatsapp-disparos',
          resource_type: 'auto', // Detecta automaticamente (image, pdf, etc)
          public_id: `midia_${Date.now()}` // Nome único
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        }
      );
      
      uploadStream.end(req.file.buffer);
    });

    console.log('✅ Upload concluído:', resultado.secure_url);

    res.json({
      sucesso: true,
      url: resultado.secure_url,
      public_id: resultado.public_id,
      tipo: resultado.resource_type,
      formato: resultado.format,
      tamanho: resultado.bytes
    });

  } catch (error) {
    console.error('❌ Erro no upload:', error);
    res.status(500).json({ 
      error: 'Erro ao fazer upload',
      detalhes: error.message 
    });
  }
});

// Endpoint para gerar mensagens com template
app.post('/gerar-mensagens', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Arquivo CSV não enviado' });
  }

  if (!req.body.template) {
    return res.status(400).json({ error: 'Template não fornecido' });
  }

  const template = req.body.template;
  const results = [];

  // Detectar separador
  const csvContent = req.file.buffer.toString('utf-8');
  const primeiraLinha = csvContent.split('\n')[0];
  const separador = primeiraLinha.includes(';') ? ';' : ',';

  const bufferStream = new stream.PassThrough();
  bufferStream.end(req.file.buffer);

  bufferStream
    .pipe(csv({ separator: separador }))
    .on('data', (data) => {
      results.push(data);
    })
    .on('end', () => {
      // Gerar mensagens substituindo variáveis
      const mensagensGeradas = results.map((linha, index) => {
        let mensagem = template;

        // Substituir cada campo do CSV no template
        Object.keys(linha).forEach((campo) => {
          const campoLimpo = campo.trim().toLowerCase();
          const placeholder = `{{${campoLimpo}}}`;
          const valor = linha[campo] || '';
          mensagem = mensagem.split(placeholder).join(valor);
        });

        return {
          id: index + 1,
          dados: linha,
          mensagem: mensagem
        };
      });

      res.json({
        total: mensagensGeradas.length,
        template: template,
        separadorDetectado: separador,
        preview: mensagensGeradas.slice(0, 5),
        mensagens: mensagensGeradas
      });
    })
    .on('error', (err) => {
      console.error('Erro ao processar CSV:', err);
      res.status(500).json({ error: 'Erro ao processar CSV' });
    });
});

// Endpoint para disparar mensagens COM WHATSAPP REAL
app.post('/disparar', express.json(), async (req, res) => {
  const { mensagens, nomeCampanha, nomeCliente, modoTeste, credenciaisCliente, nomeTemplate, idiomaTemplate, variaveisTemplate, botoesTemplate } = req.body;

  if (!mensagens || !Array.isArray(mensagens)) {
    return res.status(400).json({ error: 'Array de mensagens não fornecido' });
  }

  if (mensagens.length === 0) {
    return res.status(400).json({ error: 'Array de mensagens está vazio' });
  }

  if (!nomeTemplate) {
    return res.status(400).json({ error: 'Nome do template não fornecido' });
  }

  // Verificar se está em modo teste (mock) ou produção (WhatsApp real)
  const usarWhatsAppReal = !modoTeste;

  // Validar credenciais se for WhatsApp real
  if (usarWhatsAppReal && !credenciaisCliente) {
    return res.status(400).json({ error: 'credenciaisCliente não fornecidas' });
  }

  if (usarWhatsAppReal && !credenciaisCliente.phoneId) {
    return res.status(400).json({ error: 'phoneId é obrigatório para disparo real' });
  }

  const inicioDisparo = new Date();

// Criar campanha no banco
db.run(
  `INSERT INTO campanhas (nome, cliente, cliente_id, template, data_criacao, total_mensagens, status)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
  [
    nomeCampanha || `Campanha ${inicioDisparo.toISOString()}`,
    nomeCliente || 'Sem cliente definido',
    req.body.clienteId || null,  // ← NOVO
    nomeTemplate,
    inicioDisparo.toISOString(),
    mensagens.length,
    'em_andamento'
  ],
  async function(err) {
      if (err) {
        console.error('Erro ao criar campanha:', err);
        return res.status(500).json({ error: 'Erro ao criar campanha' });
      }

      const campanhaId = this.lastID;

      // ✅ ADICIONAR JOBS NA FILA (em vez de processar diretamente)
      const clienteId = req.body.clienteId || null;

      // Adicionar cada mensagem como job na fila
      let jobsAdicionados = 0;

      for (const item of mensagens) {
        try {
          await fila.adicionarJob(campanhaId, clienteId, {
            telefone: item.dados.telefone,
            nomeCliente: item.dados.nome || 'Sem nome',
            nomeTemplate,
            idiomaTemplate,
            parametros: item.dados,
            credenciais: credenciaisCliente,
            usarWhatsAppReal,
            variaveisTemplate,
            botoesTemplate
          });
          jobsAdicionados++;
        } catch (error) {
          console.error('Erro ao adicionar job na fila:', error);
        }
      }

      console.log(`✅ ${jobsAdicionados} jobs adicionados na fila para campanha ${campanhaId}`);

      // RESPONDER IMEDIATAMENTE
      res.json({
        campanhaId,
        metodo: usarWhatsAppReal ? 'WhatsApp Real (Meta Cloud API)' : 'Mock (Simulação)',
        status: 'em_fila',
        mensagem: 'Campanha criada! Mensagens adicionadas na fila de processamento.',
        total: mensagens.length,
        jobsAdicionados,
        consultarEm: `/campanhas/${campanhaId}`,
        estatisticasEm: `/fila/estatisticas/${campanhaId}`
      });
    }
  );
});

// Função auxiliar: Verificar se passaram 24h
function passaram24horas(dataAnterior) {
  if (!dataAnterior) return true;
  
  const agora = new Date();
  const anterior = new Date(dataAnterior);
  const diferencaHoras = (agora - anterior) / (1000 * 60 * 60);
  
  return diferencaHoras >= 24;
}

// Função auxiliar: Enviar tréplica automática (TEXTO SIMPLES - dentro de 24h)
async function enviarTreplica(telefone, contatoLoja, nomeLoja) {
  const mensagemTreplica = `Olá! Este é um canal apenas para envio de ofertas.

Para atendimento, entre em contato com nossa loja:
📞 ${contatoLoja || 'Entre em contato com a loja'}

Obrigado! 😊`;

  console.log(`📤 Enviando tréplica para ${telefone}`);
  
  // Enviar via TEXTO (permitido dentro de 24h após resposta do cliente)
  const resultado = await whatsapp.enviarTexto(telefone, mensagemTreplica);
  
  return {
    sucesso: resultado.sucesso,
    mensagem: mensagemTreplica,
    timestamp: new Date().toISOString(),
    erro: resultado.erro
  };

}

// Webhook POST - Receber e processar notificações da Meta
app.post('/webhook', express.json(), async (req, res) => {
  const timestamp = new Date().toISOString();
  const payloadBruto = JSON.stringify(req.body, null, 2);
  
  console.log('📩 Webhook recebido em:', timestamp);
  
  // Salvar no banco para debug
  db.run(
    'INSERT INTO webhook_logs (payload, data_recebimento, processado) VALUES (?, ?, ?)',
    [payloadBruto, timestamp, 0],
    function(err) {
      if (err) {
        console.error('Erro ao salvar webhook:', err);
      } else {
        console.log(`✅ Webhook salvo no banco (ID: ${this.lastID})`);
      }
    }
  );
  
  // Responder imediatamente para a Meta
  res.sendStatus(200);

  // Processar payload
  try {
    const body = req.body;

    if (body.object === 'whatsapp_business_account') {
      
      for (const entry of body.entry || []) {
        
        for (const change of entry.changes || []) {
          
          if (change.field === 'messages') {
            const value = change.value;
            
            // Verificar se tem mensagens recebidas (não status)
            if (value.messages && value.messages.length > 0) {
              
              for (const message of value.messages) {
                
                // Processar apenas mensagens de texto recebidas
                if (message.type === 'text') {
                  
                  const telefone = message.from; // Ex: 5521979669947
                  const mensagemTexto = message.text.body;
                  const timestampMsg = new Date(parseInt(message.timestamp) * 1000).toISOString();
                  
                  console.log(`📱 RESPOSTA RECEBIDA!`);
                  console.log(`   De: ${telefone}`);
                  console.log(`   Texto: "${mensagemTexto}"`);
                  
                  // Processar a resposta
                  await processarRespostaCliente(telefone, mensagemTexto, timestampMsg);
                }
              }
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('❌ Erro ao processar webhook:', error);
  }
});

// Função auxiliar: processar resposta do cliente
async function processarRespostaCliente(telefone, mensagem, timestamp) {
  console.log(`🔍 Processando resposta de ${telefone}`);

  // ⭐ VERIFICAR OPT-OUT/OPT-IN PRIMEIRO
  const isOptOut = detectarOptOut(mensagem);
  const isOptIn = detectarOptIn(mensagem);

  // Criar múltiplas variacoes do telefone para busca
  const variacoes = new Set([telefone]);

  // Normalizar: remover tudo exceto números
  let numeros = telefone.replace(/\D/g, '');

  // Adicionar versão original
  variacoes.add(numeros);
  
  // Se tem 13 dígitos (55 + DDD + 9 + 8 dígitos)
  if (numeros.length === 13 && numeros.startsWith('55')) {
    // Sem o 55
    variacoes.add(numeros.substring(2)); // 51989250478
    
    // Sem o 55, sem o 9
    variacoes.add(numeros.substring(2, 4) + numeros.substring(5)); // 5189250478
  }
  
  // Se tem 12 dígitos (55 + DDD + 8 dígitos SEM o 9)
  if (numeros.length === 12 && numeros.startsWith('55')) {
    // Sem o 55
    variacoes.add(numeros.substring(2)); // 5189250478
    
    // Sem o 55, COM o 9 adicionado
    const ddd = numeros.substring(2, 4);
    const numero = numeros.substring(4);
    variacoes.add(ddd + '9' + numero); // 51989250478
  }
  
  // Se tem 11 dígitos (DDD + 9 + 8 dígitos)
  if (numeros.length === 11) {
    // Com 55 na frente
    variacoes.add('55' + numeros); // 555189250478
    
    // Sem o 9
    variacoes.add(numeros.substring(0, 2) + numeros.substring(3)); // 5189250478
    
    // Com 55 e sem o 9
    variacoes.add('55' + numeros.substring(0, 2) + numeros.substring(3)); // 555189250478
  }
  
  // Se tem 10 dígitos (DDD + 8 dígitos SEM o 9)
  if (numeros.length === 10) {
    // Com 55 na frente
    variacoes.add('55' + numeros);
    
    // Com o 9 adicionado
    const ddd = numeros.substring(0, 2);
    const numero = numeros.substring(2);
    variacoes.add(ddd + '9' + numero);
    
    // Com 55 e com o 9
    variacoes.add('55' + ddd + '9' + numero);
  }
  
  // Converter para array
  const todasVariacoes = Array.from(variacoes);
  const placeholders = todasVariacoes.map(() => '?').join(' OR telefone = ');
  
  console.log(`🔍 Buscando variacoes (${todasVariacoes.length}):`, todasVariacoes);
  
  // Buscar mensagem enviada com qualquer variação
  db.get(
    `SELECT * FROM mensagens
     WHERE (telefone = ${placeholders})
     AND status = 'enviado'
     ORDER BY data_envio DESC
     LIMIT 1`,
    todasVariacoes,
    async (err, mensagemEnviada) => {
      if (err) {
        console.error('❌ Erro ao buscar mensagem:', err);
        return;
      }

      if (!mensagemEnviada) {
        console.log(`⚠️ Nenhuma mensagem enviada encontrada`);

        // Se for opt-out/in sem mensagem no histórico, ignorar
        if (isOptOut || isOptIn) {
          console.log(`⚠️ Palavra ${isOptOut ? 'SAIR' : 'VOLTAR'} detectada, mas sem mensagem anterior no sistema.`);
          return;
        }

        console.log(`💡 Listando últimas mensagens enviadas:`);

        db.all(
          'SELECT id, telefone, nome_cliente, data_envio FROM mensagens WHERE status = \'enviado\' ORDER BY data_envio DESC LIMIT 5',
          [],
          (err, rows) => {
            if (!err && rows) {
              rows.forEach(row => {
                console.log(`   - ID ${row.id}: ${row.telefone} (${row.nome_cliente}) em ${row.data_envio}`);
              });
            }
          }
        );
        return;
      }

      console.log(`✅ Mensagem encontrada: ID ${mensagemEnviada.id}, Campanha ${mensagemEnviada.campanha_id}`);
      console.log(`   Telefone no banco: ${mensagemEnviada.telefone}`);

      // ⭐ PROCESSAR OPT-OUT
      if (isOptOut) {
        console.log(`🚫 OPT-OUT detectado de ${telefone}`);

        // Buscar cliente_id da campanha
        db.get(
          'SELECT cliente_id FROM campanhas WHERE id = ?',
          [mensagemEnviada.campanha_id],
          async (err, campanha) => {
            if (err || !campanha) {
              console.error('❌ Erro ao buscar campanha para opt-out:', err);
              return;
            }

            const clienteId = campanha.cliente_id || 1; // Fallback para cliente ID 1
            const nomeCliente = mensagemEnviada.nome_cliente;

            try {
              await registrarOptOut(telefone, clienteId, nomeCliente);

              // Enviar confirmação
              const mensagemConfirmacao = '✅ Você foi removido da nossa lista de mensagens.\n\nNão enviaremos mais mensagens automatizadas para este número.\n\nSe mudou de ideia, responda "VOLTAR" a qualquer momento.\n\nObrigado!';

              const resultado = await whatsapp.enviarTexto(telefone, mensagemConfirmacao);

              if (resultado.sucesso) {
                console.log(`✅ Confirmação de opt-out enviada para ${telefone}`);
              } else {
                console.error(`❌ Erro ao enviar confirmação de opt-out: ${resultado.erro}`);
              }
            } catch (error) {
              console.error('❌ Erro ao processar opt-out:', error);
            }
          }
        );

        return; // Não processar fluxo normal
      }

      // ⭐ PROCESSAR OPT-IN (REATIVAÇÃO)
      if (isOptIn) {
        console.log(`✅ OPT-IN detectado de ${telefone}`);

        // Buscar cliente_id da campanha
        db.get(
          'SELECT cliente_id FROM campanhas WHERE id = ?',
          [mensagemEnviada.campanha_id],
          async (err, campanha) => {
            if (err || !campanha) {
              console.error('❌ Erro ao buscar campanha para opt-in:', err);
              return;
            }

            const clienteId = campanha.cliente_id || 1;

            try {
              const reativado = await reativarCliente(telefone, clienteId);

              if (reativado) {
                // Enviar confirmação
                const mensagemConfirmacao = '✅ Bem-vindo de volta! Você voltará a receber nossas mensagens.\n\nObrigado!';

                const resultado = await whatsapp.enviarTexto(telefone, mensagemConfirmacao);

                if (resultado.sucesso) {
                  console.log(`✅ Confirmação de opt-in enviada para ${telefone}`);
                } else {
                  console.error(`❌ Erro ao enviar confirmação de opt-in: ${resultado.erro}`);
                }
              } else {
                console.log(`⚠️ Cliente ${telefone} não estava em opt-out`);
              }
            } catch (error) {
              console.error('❌ Erro ao processar opt-in:', error);
            }
          }
        );

        return; // Não processar fluxo normal
      }

      // Atualizar mensagem com a resposta
      db.run(
        `UPDATE mensagens 
         SET status = 'respondeu', 
             data_resposta = ?, 
             resposta_cliente = ?
         WHERE id = ?`,
        [timestamp, mensagem, mensagemEnviada.id],
        async function(err) {
          if (err) {
            console.error('❌ Erro ao atualizar mensagem:', err);
            return;
          }

          console.log(`✅ Resposta registrada no banco (ID: ${mensagemEnviada.id})`);

          // Atualizar contador de respondidos na campanha
          db.run(
            `UPDATE campanhas 
             SET respondidos = respondidos + 1 
             WHERE id = ?`,
            [mensagemEnviada.campanha_id]
          );

          // Verificar se já enviou tréplica nas últimas 24h
          const umDiaAtras = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          
          db.get(
            `SELECT * FROM mensagens 
             WHERE (telefone = ${placeholders}) 
             AND resposta_automatica_enviada = 1 
             AND data_resposta_automatica > ?`,
            [...todasVariacoes, umDiaAtras],
            async (err, treplicaRecente) => {
              if (err) {
                console.error('❌ Erro ao verificar tréplica:', err);
                return;
              }

              if (treplicaRecente) {
                console.log(`⏳ Tréplica já enviada nas últimas 24h`);
                return;
              }

              // Enviar tréplica
              if (mensagemEnviada.contato_loja) {
                console.log(`📤 Enviando tréplica para ${telefone}`);
                console.log(`   Contato loja: ${mensagemEnviada.contato_loja}`);
                
                const mensagemTreplica = `Obrigado pelo retorno! Entre em contato com nossa loja: ${mensagemEnviada.contato_loja}`;
                
                const resultadoTreplica = await whatsapp.enviarTexto(
                  telefone,
                  mensagemTreplica
                );

                if (resultadoTreplica.sucesso) {
                  console.log(`✅ Tréplica enviada para ${telefone}`);
                  
                  db.run(
                    `UPDATE mensagens 
                     SET resposta_automatica_enviada = 1, 
                         data_resposta_automatica = ? 
                     WHERE id = ?`,
                    [new Date().toISOString(), mensagemEnviada.id]
                  );
                } else {
                  console.error(`❌ Erro ao enviar tréplica: ${resultadoTreplica.erro}`);
                }
              } else {
                console.log(`⚠️ Sem contato_loja configurado para ${mensagemEnviada.nome_cliente}`);
              }
            }
          );
        }
      );
    }
  );
}

// SIMULADOR - Simular resposta de cliente (para testes)
app.post('/simular-resposta', express.json(), async (req, res) => {
  const { telefone, mensagem } = req.body;

  if (!telefone) {
    return res.status(400).json({ error: 'Telefone não fornecido' });
  }

  console.log(`🎭 Simulando resposta de ${telefone}`);

  // Chamar o webhook internamente
  const webhookData = {
    telefone,
    mensagem: mensagem || 'Tenho interesse! Quero saber mais.',
    timestamp: new Date().toISOString()
  };

  // Buscar mensagem
  db.get(
    `SELECT * FROM mensagens
     WHERE telefone = ?
     AND (status = 'enviado' OR status = 'respondeu')
     ORDER BY data_envio DESC
     LIMIT 1`,
    [telefone],
    async (err, mensagemEnviada) => {
      if (err || !mensagemEnviada) {
        return res.status(404).json({ 
          error: 'Nenhuma mensagem enviada encontrada para este telefone' 
        });
      }

      let treplicaEnviada = false;
      let motivoNaoEnvio = null;

      // Atualizar para "respondeu"
      db.run(
        `UPDATE mensagens 
         SET status = 'respondeu', 
             data_resposta = ?, 
             resposta_cliente = ?
         WHERE id = ?`,
        [webhookData.timestamp, webhookData.mensagem, mensagemEnviada.id],
        async function(err) {
          if (err) {
            return res.status(500).json({ error: 'Erro ao atualizar' });
          }

          db.run(
            `UPDATE campanhas 
             SET respondidos = respondidos + 1 
             WHERE id = ?`,
            [mensagemEnviada.campanha_id]
          );

          // Verificar regra das 24h
          if (mensagemEnviada.resposta_automatica_enviada && 
              !passaram24horas(mensagemEnviada.data_resposta_automatica)) {
            motivoNaoEnvio = 'Tréplica já enviada nas últimas 24h';
            console.log(`⏳ ${motivoNaoEnvio}`);
          } else {
            // Enviar tréplica
            const resultadoTreplica = await enviarTreplica(
              telefone, 
              mensagemEnviada.contato_loja,
              mensagemEnviada.nome_cliente
            );

            if (resultadoTreplica.sucesso) {
              db.run(
                `UPDATE mensagens 
                 SET resposta_automatica_enviada = 1,
                     data_resposta_automatica = ?
                 WHERE id = ?`,
                [resultadoTreplica.timestamp, mensagemEnviada.id]
              );

              treplicaEnviada = true;
            }
          }

          res.json({
            success: true,
            mensagem: 'Resposta simulada com sucesso',
            cliente: mensagemEnviada.nome_cliente,
            telefone,
            respostaCliente: webhookData.mensagem,
            treplicaEnviada,
            motivoNaoEnvio
          });
        }
      );
    }
  );
});

// Consultar histórico de campanhas
app.get('/campanhas', (req, res) => {
  db.all('SELECT * FROM campanhas ORDER BY data_criacao DESC', [], (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao consultar campanhas' });
    }

    // Corrigir status dinamicamente baseado nos contadores reais
    const campanhasCorrigidas = rows.map(campanha => {
      const statusCalculado = calcularStatusCampanha(campanha);
      if (statusCalculado !== campanha.status) {
        // Atualizar status no banco em background
        db.run('UPDATE campanhas SET status = ? WHERE id = ?', [statusCalculado, campanha.id]);
      }
      return { ...campanha, status: statusCalculado };
    });

    res.json({ total: campanhasCorrigidas.length, campanhas: campanhasCorrigidas });
  });
});

// Consultar detalhes de uma campanha específica
app.get('/campanhas/:id', (req, res) => {
  const { id } = req.params;
  
  db.get('SELECT * FROM campanhas WHERE id = ?', [id], (err, campanha) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao consultar campanha' });
    }

    if (!campanha) {
      return res.status(404).json({ error: 'Campanha não encontrada' });
    }

    // Corrigir status dinamicamente
    const statusCalculado = calcularStatusCampanha(campanha);
    if (statusCalculado !== campanha.status) {
      db.run('UPDATE campanhas SET status = ? WHERE id = ?', [statusCalculado, campanha.id]);
      campanha.status = statusCalculado;
    }

    db.all('SELECT * FROM mensagens WHERE campanha_id = ?', [id], (err, mensagens) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar mensagens' });
      }

      // Estatísticas detalhadas
      const enviadas = mensagens.filter(m => m.status === 'enviado' || m.status === 'respondeu').length;
      const respondidas = mensagens.filter(m => m.status === 'respondeu').length;
      const erros = mensagens.filter(m => m.status === 'erro').length;
      const taxaResposta = enviadas > 0 ? ((respondidas / enviadas) * 100).toFixed(2) : 0;

      res.json({
        campanha,
        estatisticas: {
          total: mensagens.length,
          enviadas,
          respondidas,
          erros,
          taxaResposta: `${taxaResposta}%`
        },
        mensagens
      });
    });
  });
});
// DEBUG - Visualizar todo o banco de dados
app.get('/debug/database', (req, res) => {
  db.all('SELECT * FROM campanhas', [], (err, campanhas) => {
    if (err) {
      return res.status(500).json({ error: 'Erro ao consultar campanhas' });
    }
    
    db.all('SELECT * FROM mensagens', [], (err2, mensagens) => {
      if (err2) {
        return res.status(500).json({ error: 'Erro ao consultar mensagens' });
      }
      
      res.json({
        totalCampanhas: campanhas.length,
        totalMensagens: mensagens.length,
        campanhas,
        mensagens
      });
    });
  });
});
// Webhook GET - Verificação da Meta
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
    console.log('✅ Webhook verificado com sucesso!');
    res.status(200).send(challenge);
  } else {
    console.log('❌ Falha na verificação do webhook');
    res.sendStatus(403);
  }
});

// Listar campanhas de um cliente específico
app.get('/campanhas/cliente/:nomeCliente', (req, res) => {
  const { nomeCliente } = req.params;
  
  db.all(
    'SELECT * FROM campanhas WHERE cliente = ? ORDER BY data_criacao DESC',
    [nomeCliente],
    (err, campanhas) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar campanhas' });
      }
      
      res.json({
        cliente: nomeCliente,
        total: campanhas.length,
        campanhas
      });
    }
  );
});

// DEBUG - Executar consulta SQL personalizada
app.post('/debug/sql', express.json(), (req, res) => {
  const { query } = req.body;

  if (!query) {
    return res.status(400).json({ error: 'Query SQL não fornecida' });
  }

  // Sanitizar: apenas um único SELECT, sem ponto-e-vírgula, sem subqueries destrutivas
  const queryNormalizada = query.trim().replace(/;+\s*$/, '');

  if (!queryNormalizada.toUpperCase().startsWith('SELECT')) {
    return res.status(400).json({ error: 'Apenas queries SELECT são permitidas' });
  }

  // Bloquear múltiplos statements e palavras-chave perigosas
  const proibidos = /;|(\bDROP\b)|(\bDELETE\b)|(\bUPDATE\b)|(\bINSERT\b)|(\bALTER\b)|(\bCREATE\b)|(\bTRUNCATE\b)|(\bEXEC\b)/i;
  if (proibidos.test(queryNormalizada)) {
    return res.status(400).json({ error: 'Query contém comandos não permitidos' });
  }

  db.all(queryNormalizada, [], (err, rows) => {
    if (err) {
      return res.status(500).json({ error: err.message });
    }

    res.json({
      total: rows.length,
      resultados: rows
    });
  });
});
// Listar templates disponíveis (útil para documentação)
app.get('/templates', (req, res) => {
  res.json({
    templates: [
      {
        nome: 'reativacao_cliente',
        idioma: 'pt_BR',
        variaveis: ['nome', 'ultimacompra', 'contatoloja', 'nomeloja'],
        exemplo: 'Olá {{1}}! Vi que você comprou {{2}}. Entre em contato: {{3}}'
      }
      // Adicione outros templates aqui conforme criar na Meta
    ]
  });
});
// Endpoint para consultar logs de webhook
app.get('/webhook-logs', (req, res) => {
  db.all(
    'SELECT * FROM webhook_logs ORDER BY data_recebimento DESC LIMIT 10',
    [],
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }
      
      res.json({
        total: rows.length,
        logs: rows.map(row => ({
          id: row.id,
          data_recebimento: row.data_recebimento,
          processado: row.processado === 1,
          payload: JSON.parse(row.payload)
        }))
      });
    }
  );
});

// Endpoint para ver um log específico
app.get('/webhook-logs/:id', (req, res) => {
  db.get(
    'SELECT * FROM webhook_logs WHERE id = ?',
    [req.params.id],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }
      
      if (!row) {
        return res.status(404).json({ error: 'Log não encontrado' });
      }
      
      res.json({
        id: row.id,
        data_recebimento: row.data_recebimento,
        processado: row.processado === 1,
        payload: JSON.parse(row.payload)
      });
    }
  );
});

// ==================== ENDPOINTS DE CLIENTES ====================

// Listar todos os clientes ativos
app.get('/clientes', (req, res) => {
  // Remover filtro WHERE ativo = 1 para permitir filtros no front-end
  db.all(
    'SELECT * FROM clientes ORDER BY nome ASC',
    [],
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar clientes' });
      }

      res.json({
        total: rows.length,
        clientes: rows.map(c => ({
          id: c.id,
          nome: c.nome,
          phone_number_id: c.phone_number_id,
          waba_id: c.waba_id || null,
          token: c.token,
          tem_token_proprio: !!c.token,
          email: c.email,
          observacoes: c.observacoes,
          contato_loja: c.contato_loja,
          data_criacao: c.data_criacao,
          // Garante que ativo seja sempre 0 ou 1 (PostgreSQL pode retornar boolean)
          ativo: Number(c.ativo) || 0
        }))
      });
    }
  );
});

// Buscar cliente específico
app.get('/clientes/:id', (req, res) => {
  db.get(
    'SELECT * FROM clientes WHERE id = ?',
    [req.params.id],
    (err, cliente) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar cliente' });
      }
      
      if (!cliente) {
        return res.status(404).json({ error: 'Cliente não encontrado' });
      }
      
      res.json({
        id: cliente.id,
        nome: cliente.nome,
        phone_number_id: cliente.phone_number_id,
        waba_id: cliente.waba_id || null,
        token: cliente.token || null,
        email: cliente.email,
        observacoes: cliente.observacoes,
        contato_loja: cliente.contato_loja,
        data_criacao: cliente.data_criacao
      });
    }
  );
});

// Criar novo cliente
app.post('/clientes', express.json(), (req, res) => {
  const { nome, phone_number_id, token, email, observacoes, contato_loja } = req.body;

  if (!nome || !phone_number_id) {
    return res.status(400).json({
      error: 'Nome e Phone Number ID são obrigatórios'
    });
  }

  if (!contato_loja || contato_loja.trim() === '') {
    return res.status(400).json({
      error: 'Contato da Loja é obrigatório'
    });
  }

  db.run(
    `INSERT INTO clientes (nome, phone_number_id, token, email, observacoes, contato_loja, ativo, data_criacao)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      nome,
      phone_number_id,
      token || null,
      email || null,
      observacoes || null,
      contato_loja.trim(),
      1, // ← Sempre criar como ATIVO
      new Date().toISOString()
    ],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Erro ao criar cliente' });
      }

      res.json({
        success: true,
        cliente_id: this.lastID,
        mensagem: 'Cliente criado com sucesso'
      });
    }
  );
});

// Atualizar cliente
app.put('/clientes/:id', express.json(), (req, res) => {
  const { nome, phone_number_id, token, email, observacoes, contato_loja, ativo } = req.body;

  if (contato_loja !== undefined && contato_loja.trim() === '') {
    return res.status(400).json({
      error: 'Contato da Loja não pode ser vazio'
    });
  }

  db.run(
    `UPDATE clientes
     SET nome = ?, phone_number_id = ?, token = ?, email = ?, observacoes = ?, contato_loja = ?, ativo = ?
     WHERE id = ?`,
    [nome, phone_number_id, token || null, email || null, observacoes || null, contato_loja || null, ativo !== undefined ? ativo : 1, req.params.id],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Erro ao atualizar cliente' });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Cliente não encontrado' });
      }

      res.json({ success: true, mensagem: 'Cliente atualizado' });
    }
  );
});

// Alternar status do cliente (ativar/desativar)
app.patch('/clientes/:id/toggle-status', (req, res) => {
  // Primeiro busca o status atual
  db.get('SELECT id, ativo FROM clientes WHERE id = ?', [req.params.id], (err, cliente) => {
    if (err) {
      console.error('❌ Erro ao buscar cliente:', err);
      return res.status(500).json({ error: 'Erro ao buscar cliente: ' + err.message });
    }

    if (!cliente) {
      console.error('❌ Cliente não encontrado:', req.params.id);
      return res.status(404).json({ error: 'Cliente não encontrado' });
    }

    // Garante que ativo seja tratado como número (0 ou 1)
    // PostgreSQL pode retornar boolean, SQLite retorna integer
    const statusAtual = Number(cliente.ativo);
    const novoStatus = statusAtual === 1 ? 0 : 1;

    console.log(`🔄 Toggle status cliente ${cliente.id}: ${statusAtual} → ${novoStatus}`);

    db.run(
      'UPDATE clientes SET ativo = ? WHERE id = ?',
      [novoStatus, req.params.id],
      function(err) {
        if (err) {
          console.error('❌ Erro ao atualizar status:', err);
          return res.status(500).json({ error: 'Erro ao atualizar status: ' + err.message });
        }

        console.log(`✅ Status atualizado com sucesso. Linhas afetadas: ${this.changes || 'unknown'}`);

        res.json({
          success: true,
          mensagem: novoStatus === 1 ? 'Cliente ativado com sucesso' : 'Cliente desativado com sucesso',
          ativo: novoStatus,
          statusAnterior: statusAtual
        });
      }
    );
  });
});

// Desativar cliente (soft delete)
app.delete('/clientes/:id', (req, res) => {
  db.run(
    'UPDATE clientes SET ativo = 0 WHERE id = ?',
    [req.params.id],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Erro ao desativar cliente' });
      }

      res.json({ success: true, mensagem: 'Cliente desativado' });
    }
  );
});

// Listar campanhas de um cliente
app.get('/clientes/:id/campanhas', (req, res) => {
  const clienteId = req.params.id;

  db.all(
    'SELECT * FROM campanhas WHERE cliente_id = ? ORDER BY data_criacao DESC',
    [clienteId],
    (err, campanhas) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar campanhas' });
      }

      // Corrigir status dinamicamente
      const campanhasCorrigidas = campanhas.map(campanha => {
        const statusCalculado = calcularStatusCampanha(campanha);
        if (statusCalculado !== campanha.status) {
          db.run('UPDATE campanhas SET status = ? WHERE id = ?', [statusCalculado, campanha.id]);
        }
        return { ...campanha, status: statusCalculado };
      });

      res.json({
        cliente_id: clienteId,
        total: campanhasCorrigidas.length,
        campanhas: campanhasCorrigidas
      });
    }
  );
});

// Estatísticas do cliente
app.get('/clientes/:id/estatisticas', (req, res) => {
  const clienteId = req.params.id;
  
  db.all(
    `SELECT * FROM campanhas WHERE cliente_id = ?`,
    [clienteId],
    (err, campanhas) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao consultar campanhas' });
      }
      
      const stats = {
        total_campanhas: campanhas.length,
        total_mensagens: campanhas.reduce((sum, c) => sum + c.total_mensagens, 0),
        total_enviados: campanhas.reduce((sum, c) => sum + (c.enviados || 0), 0),
        total_erros: campanhas.reduce((sum, c) => sum + (c.erros || 0), 0),
        total_respondidos: campanhas.reduce((sum, c) => sum + (c.respondidos || 0), 0)
      };
      
      stats.taxa_resposta = stats.total_enviados > 0 
        ? ((stats.total_respondidos / stats.total_enviados) * 100).toFixed(2) + '%'
        : '0%';
      
      // Corrigir status dinamicamente
      const campanhasCorrigidas = campanhas.map(campanha => {
        const statusCalculado = calcularStatusCampanha(campanha);
        if (statusCalculado !== campanha.status) {
          db.run('UPDATE campanhas SET status = ? WHERE id = ?', [statusCalculado, campanha.id]);
        }
        return { ...campanha, status: statusCalculado };
      });

      res.json({
        cliente_id: clienteId,
        estatisticas: stats,
        campanhas: campanhasCorrigidas
      });
    }
  );
});

// ==================== ENDPOINTS DE RELATÓRIOS ====================

// Relatório Sintético (agregado por campanha)
app.post('/relatorios/sintetico', async (req, res) => {
  try {
    const { clienteId, filtroTipo, dias, campanhaIds } = req.body;

    if (!clienteId) {
      return res.status(400).json({ error: 'Cliente é obrigatório' });
    }

    let campanhas;

    if (filtroTipo === 'periodo' && dias) {
      // Filtrar por período
      const dataLimite = new Date();
      dataLimite.setDate(dataLimite.getDate() - dias);

      campanhas = await new Promise((resolve, reject) => {
        db.all(
          `SELECT * FROM campanhas
           WHERE cliente_id = ? AND data_criacao >= ?
           ORDER BY data_criacao DESC`,
          [clienteId, dataLimite.toISOString()],
          (err, rows) => err ? reject(err) : resolve(rows)
        );
      });
    } else if (filtroTipo === 'campanhas' && campanhaIds && campanhaIds.length > 0) {
      // Filtrar por campanhas específicas
      const placeholders = campanhaIds.map(() => '?').join(',');
      campanhas = await new Promise((resolve, reject) => {
        db.all(
          `SELECT * FROM campanhas
           WHERE id IN (${placeholders}) AND cliente_id = ?
           ORDER BY data_criacao DESC`,
          [...campanhaIds, clienteId],
          (err, rows) => err ? reject(err) : resolve(rows)
        );
      });
    } else {
      return res.status(400).json({ error: 'Filtro inválido' });
    }

    // Para cada campanha, calcular estatísticas
    const relatorio = await Promise.all(campanhas.map(async (campanha) => {
      const stats = await new Promise((resolve, reject) => {
        db.all(
          `SELECT
            COUNT(*) as disparados,
            SUM(CASE WHEN status IN ('entregue', 'lido', 'respondido') THEN 1 ELSE 0 END) as entregues,
            SUM(CASE WHEN status IN ('lido', 'respondido') THEN 1 ELSE 0 END) as lidos,
            SUM(CASE WHEN status = 'respondido' THEN 1 ELSE 0 END) as respondidos
           FROM mensagens
           WHERE campanha_id = ?`,
          [campanha.id],
          (err, rows) => err ? reject(err) : resolve(rows[0])
        );
      });

      return {
        id_campanha: campanha.id,
        nome_campanha: campanha.nome,
        disparados: stats.disparados || 0,
        entregues: stats.entregues || 0,
        lidos: stats.lidos || 0,
        respondidos: stats.respondidos || 0
      };
    }));

    res.json({
      success: true,
      tipo: 'sintetico',
      cliente_id: clienteId,
      filtro: filtroTipo,
      total_campanhas: relatorio.length,
      dados: relatorio
    });

  } catch (error) {
    console.error('Erro ao gerar relatório sintético:', error);
    res.status(500).json({ error: 'Erro ao gerar relatório: ' + error.message });
  }
});

// Relatório Analítico (linha por mensagem)
app.post('/relatorios/analitico', async (req, res) => {
  try {
    const { clienteId, filtroTipo, dias, campanhaIds } = req.body;

    if (!clienteId) {
      return res.status(400).json({ error: 'Cliente é obrigatório' });
    }

    let mensagens;

    if (filtroTipo === 'periodo' && dias) {
      // Filtrar por período
      const dataLimite = new Date();
      dataLimite.setDate(dataLimite.getDate() - dias);

      mensagens = await new Promise((resolve, reject) => {
        db.all(
          `SELECT m.*, c.nome as nome_campanha
           FROM mensagens m
           JOIN campanhas c ON m.campanha_id = c.id
           WHERE c.cliente_id = ? AND m.data_envio >= ?
           ORDER BY m.data_envio DESC`,
          [clienteId, dataLimite.toISOString()],
          (err, rows) => err ? reject(err) : resolve(rows)
        );
      });
    } else if (filtroTipo === 'campanhas' && campanhaIds && campanhaIds.length > 0) {
      // Filtrar por campanhas específicas
      const placeholders = campanhaIds.map(() => '?').join(',');
      mensagens = await new Promise((resolve, reject) => {
        db.all(
          `SELECT m.*, c.nome as nome_campanha
           FROM mensagens m
           JOIN campanhas c ON m.campanha_id = c.id
           WHERE m.campanha_id IN (${placeholders}) AND c.cliente_id = ?
           ORDER BY m.data_envio DESC`,
          [...campanhaIds, clienteId],
          (err, rows) => err ? reject(err) : resolve(rows)
        );
      });
    } else {
      return res.status(400).json({ error: 'Filtro inválido' });
    }

    // Formatar dados para o relatório
    const relatorio = mensagens.map(msg => ({
      id: msg.id,
      campanha: msg.nome_campanha,
      telefone: msg.telefone,
      status: msg.status,
      data_envio: msg.data_envio,
      data_entrega: msg.data_entrega || '-',
      data_leitura: msg.data_leitura || '-',
      respondeu: msg.status === 'respondido' ? 'Sim' : 'Não'
    }));

    res.json({
      success: true,
      tipo: 'analitico',
      cliente_id: clienteId,
      filtro: filtroTipo,
      total_mensagens: relatorio.length,
      dados: relatorio
    });

  } catch (error) {
    console.error('Erro ao gerar relatório analítico:', error);
    res.status(500).json({ error: 'Erro ao gerar relatório: ' + error.message });
  }
});

// ==================== RELATÓRIO DE OPT-OUTS ====================

// Endpoint para exportar opt-outs em CSV
app.get('/relatorios/opt-outs', async (req, res) => {
  try {
    const { clienteId } = req.query;

    if (!clienteId) {
      return res.status(400).json({ error: 'Cliente ID é obrigatório' });
    }

    console.log(`📊 Gerando relatório de opt-outs para cliente ${clienteId}`);

    // Buscar todos opt-outs do cliente (ativos e inativos)
    const optOuts = await new Promise((resolve, reject) => {
      db.all(
        `SELECT
          telefone,
          nome_cliente,
          data_optout,
          ativo,
          data_reativacao
         FROM opt_outs
         WHERE cliente_id = ?
         ORDER BY data_optout DESC`,
        [clienteId],
        (err, rows) => {
          if (err) {
            console.error('Erro ao buscar opt-outs:', err);
            reject(err);
          } else {
            resolve(rows);
          }
        }
      );
    });

    console.log(`✅ ${optOuts.length} opt-outs encontrados`);

    // Gerar CSV
    const csvHeader = 'Telefone,Nome,Data Opt-Out,Status,Data Reativação\n';
    const csvRows = optOuts.map(opt => {
      const telefone = opt.telefone || '';
      const nome = (opt.nome_cliente || 'Não informado').replace(/,/g, ' '); // Remove vírgulas
      const dataOptOut = opt.data_optout || '';
      const status = opt.ativo === 1 ? 'Ativo' : 'Reativado';
      const dataReativacao = opt.data_reativacao || '';

      return `${telefone},${nome},${dataOptOut},${status},${dataReativacao}`;
    }).join('\n');

    const csvContent = csvHeader + csvRows;

    // Configurar headers para download
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="opt-outs-cliente-${clienteId}-${Date.now()}.csv"`);

    // Adicionar BOM UTF-8 para Excel reconhecer encoding
    res.send('\uFEFF' + csvContent);

  } catch (error) {
    console.error('❌ Erro ao gerar relatório de opt-outs:', error);
    res.status(500).json({ error: 'Erro ao gerar relatório: ' + error.message });
  }
});

// Endpoint para estatísticas de opt-outs (JSON)
app.get('/relatorios/opt-outs/stats', async (req, res) => {
  try {
    const { clienteId } = req.query;

    if (!clienteId) {
      return res.status(400).json({ error: 'Cliente ID é obrigatório' });
    }

    // Buscar estatísticas
    const stats = await new Promise((resolve, reject) => {
      db.get(
        `SELECT
          COUNT(*) as total,
          SUM(CASE WHEN ativo = 1 THEN 1 ELSE 0 END) as ativos,
          SUM(CASE WHEN ativo = 0 THEN 1 ELSE 0 END) as reativados
         FROM opt_outs
         WHERE cliente_id = ?`,
        [clienteId],
        (err, row) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });

    res.json({
      success: true,
      cliente_id: clienteId,
      total_opt_outs: stats.total || 0,
      ativos: stats.ativos || 0,
      reativados: stats.reativados || 0
    });

  } catch (error) {
    console.error('Erro ao buscar estatísticas de opt-outs:', error);
    res.status(500).json({ error: 'Erro ao buscar estatísticas: ' + error.message });
  }
});

// ==================== ENDPOINTS DE PRIORIZAÇÃO (INFOPRODUTOS) ====================

// Download do modelo de planilha
app.get('/priorizacoes/modelo', (req, res) => {
  const XLSX = require('xlsx');

  const dados = [
    {
      nome: 'João Silva',
      telefone: '5511999998888',
      data_captura: '15/03/2026',
      email: 'joao@email.com',
      tags: 'webinar_maio||abandono_carrinho',
      engajamento: 75,
      data_ultima_acao: '20/03/2026',
      origem: 'campanha_lancamento',
      produto: 'Curso de Marketing Digital'
    },
    {
      nome: 'Maria Souza',
      telefone: '5521988887777',
      data_captura: '01/02/2026',
      email: 'maria@email.com',
      tags: 'boleto_gerado',
      engajamento: 45,
      data_ultima_acao: '10/02/2026',
      origem: 'pagina_vendas',
      produto: 'Curso de Marketing Digital'
    }
  ];

  const worksheet = XLSX.utils.json_to_sheet(dados);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Modelo');

  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="modelo_priorizacao.xlsx"');
  res.send(buffer);
});

// Listar todas as priorizações
app.get('/priorizacoes', async (req, res) => {
  try {
    const { clienteId } = req.query;
    const priorizacoes = await priorizacaoService.listarPriorizacoes(clienteId);

    res.json({
      success: true,
      total: priorizacoes.length,
      priorizacoes
    });
  } catch (error) {
    console.error('Erro ao listar priorizações:', error);
    res.status(500).json({ error: error.message });
  }
});

// Etapa 1: Upload e validação do arquivo (infoprodutos)
app.post('/priorizacoes/upload', upload.single('file'), async (req, res) => {
  const startTime = Date.now();

  try {
    console.log('📤 [PRIORIZAÇÃO] Iniciando upload...');

    if (!req.file) {
      return res.status(400).json({ error: 'Arquivo não enviado' });
    }

    console.log(`📄 [PRIORIZAÇÃO] Arquivo recebido: ${req.file.originalname} (${(req.file.size / 1024).toFixed(2)} KB)`);

    const { clienteId, nome } = req.body;

    if (!nome) {
      return res.status(400).json({ error: 'Nome da priorização é obrigatório' });
    }

    console.log(`📝 [PRIORIZAÇÃO] Nome: "${nome}", Cliente ID: ${clienteId || 'não informado'}`);

    // Processar arquivo
    const processStart = Date.now();
    const { dados, colunas, tagsUnicas } = priorizacaoService.processarArquivo(
      req.file.buffer,
      req.file.originalname
    );
    console.log(`✅ [PRIORIZAÇÃO] Arquivo processado em ${Date.now() - processStart}ms - ${dados.length} leads encontrados`);
    console.log(`🏷️ [PRIORIZAÇÃO] Tags únicas encontradas: ${tagsUnicas.length}`);
    console.log(`📊 [PRIORIZAÇÃO] Colunas: ${colunas.join(', ')}`);

    // Criar registro de priorização
    const priorizacaoId = await priorizacaoService.criarPriorizacao(
      clienteId || null,
      nome,
      dados.length
    );
    console.log(`✅ [PRIORIZAÇÃO] Priorização criada (ID: ${priorizacaoId})`);

    // Salvar dados brutos
    const dadosBrutos = dados.map(d => ({
      id_lead: d.id_lead || d.id || null,
      nome: d.nome || null,
      telefone: d.telefone || null,
      email: d.email || null,
      tags: d.tags ? d.tags.toString() : null,
      data_captura: d.data_captura || null,
      data_ultima_acao: d.data_ultima_acao || null,
      engajamento_raw: d.engajamento !== undefined && d.engajamento !== '' ? d.engajamento : null,
      origem: d.origem || null,
      produto: d.produto || null,
      elegivel: 0,
      motivo_exclusao: 'Aguardando aplicação de filtros',
      nivel_intencao: null,
      intencao_score: null,
      engajamento_score: null,
      recencia_score: null,
      score_final: null,
      prioridade: null
    }));

    await priorizacaoService.salvarResultados(priorizacaoId, dadosBrutos);

    const totalTime = Date.now() - startTime;
    console.log(`✅ [PRIORIZAÇÃO] Upload concluído! Tempo total: ${totalTime}ms`);

    // Verificar se há tags não mapeadas
    let tagsNaoMapeadas = [];
    if (tagsUnicas.length > 0 && clienteId) {
      tagsNaoMapeadas = await priorizacaoService.buscarTagsNaoMapeadas(priorizacaoId, clienteId);
    }

    res.json({
      success: true,
      priorizacao_id: priorizacaoId,
      total_leads: dados.length,
      colunas_encontradas: colunas,
      tags_unicas: tagsUnicas,
      total_tags_unicas: tagsUnicas.length,
      tags_nao_mapeadas: tagsNaoMapeadas,
      total_tags_nao_mapeadas: tagsNaoMapeadas.length,
      preview: dados.slice(0, 5),
      mensagem: tagsNaoMapeadas.length > 0
        ? 'Upload concluído! Existem tags não mapeadas. Próximo passo: mapear tags.'
        : 'Upload concluído! Próximo passo: aplicar filtros de elegibilidade.'
    });

  } catch (error) {
    console.error(`❌ [PRIORIZAÇÃO] Erro no upload:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Etapa 2: Aplicar filtros de elegibilidade (infoprodutos)
app.post('/priorizacoes/:id/aplicar-filtros', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);
    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar todos os resultados
    const resultados = await priorizacaoService.buscarResultados(priorizacaoId);

    // Buscar opt-outs do cliente
    const optOutSet = priorizacao.cliente_id
      ? await priorizacaoService.buscarOptOuts(priorizacao.cliente_id)
      : new Set();

    // 1. Verificar elegibilidade individual
    const resultadosProcessados = resultados.map(r => {
      const { elegivel, motivo } = priorizacaoUtils.verificarElegibilidadeLead(r, optOutSet);
      return {
        id: r.id,
        telefone: (r.telefone || '').toString().trim(),
        elegivel: elegivel ? 1 : 0,
        motivo_exclusao: motivo
      };
    });

    // 2. Dedup por telefone entre os elegíveis
    const elegiveisPre = resultadosProcessados.filter(r => r.elegivel === 1);
    const telefoneVisto = new Set();
    const duplicadosIds = new Set();

    // Para dedup, precisamos dados completos — buscar do resultados original
    const resultadoMap = {};
    resultados.forEach(r => { resultadoMap[r.id] = r; });

    // Agrupar elegíveis por telefone
    const porTelefone = {};
    for (const r of elegiveisPre) {
      if (!r.telefone) continue;
      if (!porTelefone[r.telefone]) porTelefone[r.telefone] = [];
      porTelefone[r.telefone].push(r);
    }

    // Para cada telefone duplicado, manter apenas o melhor
    for (const tel of Object.keys(porTelefone)) {
      const grupo = porTelefone[tel];
      if (grupo.length <= 1) continue;

      // Ordenar por potencial (mais dados = melhor)
      grupo.sort((a, b) => {
        const origA = resultadoMap[a.id] || {};
        const origB = resultadoMap[b.id] || {};
        const tagsA = (origA.tags || '').split('||').filter(t => t.trim()).length;
        const tagsB = (origB.tags || '').split('||').filter(t => t.trim()).length;
        if (tagsB !== tagsA) return tagsB - tagsA;
        const engA = parseInt(origA.engajamento_raw) || 0;
        const engB = parseInt(origB.engajamento_raw) || 0;
        return engB - engA;
      });

      // Marcar duplicados (todos exceto o primeiro)
      for (let i = 1; i < grupo.length; i++) {
        duplicadosIds.add(grupo[i].id);
      }
    }

    // Aplicar dedup
    for (const r of resultadosProcessados) {
      if (duplicadosIds.has(r.id)) {
        r.elegivel = 0;
        r.motivo_exclusao = 'duplicado';
      }
    }

    // Atualizar resultados no banco
    for (const resultado of resultadosProcessados) {
      await new Promise((resolve, reject) => {
        db.run(
          `UPDATE priorizacao_resultados
           SET elegivel = ?, motivo_exclusao = ?
           WHERE id = ?`,
          [resultado.elegivel, resultado.motivo_exclusao, resultado.id],
          (err) => err ? reject(err) : resolve()
        );
      });
    }

    // Estatísticas
    const totalElegiveis = resultadosProcessados.filter(r => r.elegivel === 1).length;
    const totalExcluidos = resultadosProcessados.filter(r => r.elegivel === 0).length;

    const estatisticasExclusao = {};
    resultadosProcessados
      .filter(r => r.elegivel === 0)
      .forEach(r => {
        const motivo = r.motivo_exclusao || 'Desconhecido';
        estatisticasExclusao[motivo] = (estatisticasExclusao[motivo] || 0) + 1;
      });

    await priorizacaoService.atualizarEstatisticas(
      priorizacaoId, totalElegiveis, totalExcluidos, 'filtros_aplicados'
    );

    res.json({
      success: true,
      priorizacao_id: priorizacaoId,
      total_entrada: resultados.length,
      total_elegiveis: totalElegiveis,
      total_excluidos: totalExcluidos,
      taxa_elegibilidade: ((totalElegiveis / resultados.length) * 100).toFixed(2) + '%',
      estatisticas_exclusao: estatisticasExclusao,
      mensagem: 'Filtros aplicados! Próximo passo: calcular scores'
    });

  } catch (error) {
    console.error('Erro ao aplicar filtros:', error);
    res.status(500).json({ error: error.message });
  }
});

// Etapa 3: Calcular scores e priorizar (infoprodutos)
app.post('/priorizacoes/:id/calcular-scores', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);
    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar apenas elegíveis
    const elegiveis = await priorizacaoService.buscarResultados(priorizacaoId, { elegivel: 1 });

    if (elegiveis.length === 0) {
      return res.status(400).json({ error: 'Nenhum lead elegível para calcular scores' });
    }

    // Buscar mapeamento de tags do produtor
    let mapeamentoMap = {};
    let temMapeamento = false;
    if (priorizacao.cliente_id) {
      const mapeamentos = await priorizacaoService.buscarMapeamentoTags(priorizacao.cliente_id);
      mapeamentos.forEach(m => { mapeamentoMap[m.tag_original] = m.nivel_intencao; });
      temMapeamento = mapeamentos.length > 0;
    }

    // Detectar modo de scoring
    const { modo, dadosFaltantes } = priorizacaoUtils.detectarModoScoring(elegiveis, temMapeamento);
    console.log(`🎯 [PRIORIZAÇÃO] Modo de scoring: ${modo}, dados faltantes: ${dadosFaltantes.join(', ') || 'nenhum'}`);

    // Salvar modo de scoring
    await priorizacaoService.atualizarModoScoring(priorizacaoId, modo, dadosFaltantes);

    // Processar scores
    const resultadosComScores = elegiveis.map(r => {
      if (modo === 'sem_scoring') {
        return { id: r.id, nivel_intencao: null, intencao_score: null, engajamento_score: null, recencia_score: null, score_final: null, prioridade: null };
      }

      const { score: intencaoScore, nivel } = priorizacaoUtils.calcularIntencaoScore(r.tags, mapeamentoMap);
      const engajamentoScore = priorizacaoUtils.calcularEngajamentoScore(r.engajamento_raw);
      const dias = priorizacaoUtils.calcularDiasRecencia(r.data_captura, r.data_ultima_acao);
      const recenciaScore = priorizacaoUtils.calcularRecenciaScore(dias);
      const scoreFinal = priorizacaoUtils.calcularScoreFinal(intencaoScore, engajamentoScore, recenciaScore, modo);
      const prioridade = priorizacaoUtils.classificarPrioridade(scoreFinal);

      return {
        id: r.id,
        nivel_intencao: nivel,
        intencao_score: intencaoScore,
        engajamento_score: engajamentoScore,
        recencia_score: recenciaScore,
        score_final: scoreFinal,
        prioridade
      };
    });

    // Atualizar scores no banco
    for (const resultado of resultadosComScores) {
      await new Promise((resolve, reject) => {
        db.run(
          `UPDATE priorizacao_resultados
           SET nivel_intencao = ?, intencao_score = ?, engajamento_score = ?,
               recencia_score = ?, score_final = ?, prioridade = ?
           WHERE id = ?`,
          [
            resultado.nivel_intencao,
            resultado.intencao_score,
            resultado.engajamento_score,
            resultado.recencia_score,
            resultado.score_final,
            resultado.prioridade,
            resultado.id
          ],
          (err) => err ? reject(err) : resolve()
        );
      });
    }

    // Atualizar status
    await priorizacaoService.atualizarEstatisticas(
      priorizacaoId,
      priorizacao.total_clientes_elegiveis,
      priorizacao.total_clientes_excluidos,
      'concluido'
    );

    // Estatísticas por prioridade
    const comScore = resultadosComScores.filter(r => r.score_final !== null);
    const estatisticasPrioridade = {
      alta: comScore.filter(r => r.prioridade === 'alta').length,
      media: comScore.filter(r => r.prioridade === 'media').length,
      baixa: comScore.filter(r => r.prioridade === 'baixa').length
    };

    res.json({
      success: true,
      priorizacao_id: priorizacaoId,
      modo_scoring: modo,
      dados_faltantes: dadosFaltantes,
      total_processados: resultadosComScores.length,
      estatisticas_prioridade: estatisticasPrioridade,
      score_medio: comScore.length > 0
        ? (comScore.reduce((sum, r) => sum + r.score_final, 0) / comScore.length).toFixed(4)
        : null,
      mensagem: modo === 'sem_scoring'
        ? 'Dados insuficientes para scoring. Leads serão disparados em ordem aleatória.'
        : 'Scores calculados! Priorização concluída.',
      proximos_passos: [
        'GET /priorizacoes/' + priorizacaoId + ' - Ver detalhes',
        'GET /priorizacoes/' + priorizacaoId + '/download - Baixar Excel',
        'GET /priorizacoes/' + priorizacaoId + '/download-disparo - Baixar CSV para disparo'
      ]
    });

  } catch (error) {
    console.error('Erro ao calcular scores:', error);
    res.status(500).json({ error: error.message });
  }
});

// Buscar detalhes de uma priorização
app.get('/priorizacoes/:id', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar resultados com filtros opcionais
    const { elegivel, prioridade, limit } = req.query;
    const filtros = {};

    if (elegivel !== undefined) {
      filtros.elegivel = parseInt(elegivel);
    }

    if (prioridade) {
      filtros.prioridade = prioridade;
    }

    let resultados = await priorizacaoService.buscarResultados(priorizacaoId, filtros);

    // Aplicar limite se fornecido
    if (limit) {
      resultados = resultados.slice(0, parseInt(limit));
    }

    // Parsear dados_originais
    const resultadosFormatados = resultados.map(r => ({
      ...r,
      dados_originais: JSON.parse(r.dados_originais)
    }));

    res.json({
      success: true,
      priorizacao,
      total_resultados: resultados.length,
      resultados: resultadosFormatados
    });

  } catch (error) {
    console.error('Erro ao buscar priorização:', error);
    res.status(500).json({ error: error.message });
  }
});

// Download da planilha priorizada (Excel)
app.get('/priorizacoes/:id/download', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar todos os resultados ordenados por score
    const resultados = await priorizacaoService.buscarResultados(priorizacaoId, {
      ordenacao: 'elegivel DESC, score_final DESC'
    });

    // Gerar planilha
    const bufferExcel = priorizacaoService.gerarPlanilhaPriorizada(resultados);

    // Enviar arquivo
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="priorizacao_${priorizacaoId}_${priorizacao.nome}.xlsx"`);
    res.send(bufferExcel);

  } catch (error) {
    console.error('Erro ao gerar planilha:', error);
    res.status(500).json({ error: error.message });
  }
});

// Download do CSV para disparo (apenas elegíveis)
app.get('/priorizacoes/:id/download-disparo', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar apenas elegíveis ordenados por score
    const resultados = await priorizacaoService.buscarResultados(priorizacaoId, {
      elegivel: 1,
      ordenacao: 'score_final DESC'
    });

    // Gerar CSV
    const bufferCSV = priorizacaoService.gerarCSVDisparo(resultados);

    // Enviar arquivo
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="disparo_${priorizacaoId}_${priorizacao.nome}.csv"`);
    res.send(bufferCSV);

  } catch (error) {
    console.error('Erro ao gerar CSV:', error);
    res.status(500).json({ error: error.message });
  }
});

// Ver clientes excluídos com motivo
app.get('/priorizacoes/:id/excluidos', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    // Buscar excluídos
    const excluidos = await priorizacaoService.buscarResultados(priorizacaoId, {
      elegivel: 0
    });

    // Agrupar por motivo
    const porMotivo = {};
    excluidos.forEach(e => {
      const motivo = e.motivo_exclusao || 'Desconhecido';
      if (!porMotivo[motivo]) {
        porMotivo[motivo] = [];
      }
      porMotivo[motivo].push({
        id_lead: e.id_lead,
        nome: e.nome,
        telefone: e.telefone
      });
    });

    res.json({
      success: true,
      priorizacao_id: priorizacaoId,
      total_excluidos: excluidos.length,
      excluidos_por_motivo: porMotivo
    });

  } catch (error) {
    console.error('Erro ao buscar excluídos:', error);
    res.status(500).json({ error: error.message });
  }
});

// Estatísticas detalhadas
app.get('/priorizacoes/:id/estatisticas', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);

    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    const resultados = await priorizacaoService.buscarResultados(priorizacaoId);
    const elegiveis = resultados.filter(r => r.elegivel === 1);

    // Calcular estatísticas
    const stats = {
      total_leads: resultados.length,
      elegiveis: elegiveis.length,
      excluidos: resultados.length - elegiveis.length,
      taxa_elegibilidade: ((elegiveis.length / resultados.length) * 100).toFixed(2) + '%',
      modo_scoring: priorizacao.modo_scoring || 'completo',
      dados_faltantes: priorizacao.dados_faltantes ? JSON.parse(priorizacao.dados_faltantes) : [],

      // Scores médios
      score_final_medio: elegiveis.length > 0
        ? (elegiveis.reduce((sum, r) => sum + (r.score_final || 0), 0) / elegiveis.length).toFixed(4)
        : 0,

      intencao_score_medio: elegiveis.length > 0
        ? (elegiveis.reduce((sum, r) => sum + (r.intencao_score || 0), 0) / elegiveis.length).toFixed(4)
        : 0,

      engajamento_score_medio: elegiveis.length > 0
        ? (elegiveis.reduce((sum, r) => sum + (r.engajamento_score || 0), 0) / elegiveis.length).toFixed(4)
        : 0,

      recencia_score_medio: elegiveis.length > 0
        ? (elegiveis.reduce((sum, r) => sum + (r.recencia_score || 0), 0) / elegiveis.length).toFixed(4)
        : 0,

      // Por prioridade
      prioridades: {
        alta: elegiveis.filter(r => r.prioridade === 'alta').length,
        media: elegiveis.filter(r => r.prioridade === 'media').length,
        baixa: elegiveis.filter(r => r.prioridade === 'baixa').length
      },

      // Top 10 scores
      top_10_scores: elegiveis
        .sort((a, b) => (b.score_final || 0) - (a.score_final || 0))
        .slice(0, 10)
        .map(r => ({
          id_lead: r.id_lead,
          nome: r.nome,
          score_final: r.score_final,
          prioridade: r.prioridade
        }))
    };

    res.json({
      success: true,
      priorizacao,
      estatisticas: stats
    });

  } catch (error) {
    console.error('Erro ao calcular estatísticas:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==================== ENDPOINTS DE MAPEAMENTO DE TAGS ====================

// Listar tags não mapeadas de uma priorização
app.get('/priorizacoes/:id/tags-nao-mapeadas', async (req, res) => {
  try {
    const priorizacaoId = parseInt(req.params.id);
    const priorizacao = await priorizacaoService.buscarPriorizacao(priorizacaoId);

    if (!priorizacao) {
      return res.status(404).json({ error: 'Priorização não encontrada' });
    }

    if (!priorizacao.cliente_id) {
      return res.json({ success: true, tags_nao_mapeadas: [], total: 0 });
    }

    const tagsNaoMapeadas = await priorizacaoService.buscarTagsNaoMapeadas(
      priorizacaoId, priorizacao.cliente_id
    );

    res.json({
      success: true,
      tags_nao_mapeadas: tagsNaoMapeadas,
      total: tagsNaoMapeadas.length
    });

  } catch (error) {
    console.error('Erro ao buscar tags não mapeadas:', error);
    res.status(500).json({ error: error.message });
  }
});

// Listar mapeamento de tags de um cliente
app.get('/clientes/:id/mapeamento-tags', async (req, res) => {
  try {
    const clienteId = parseInt(req.params.id);
    const mapeamentos = await priorizacaoService.buscarMapeamentoTags(clienteId);

    res.json({
      success: true,
      mapeamentos,
      total: mapeamentos.length
    });

  } catch (error) {
    console.error('Erro ao buscar mapeamento de tags:', error);
    res.status(500).json({ error: error.message });
  }
});

// Salvar/atualizar mapeamento de tags em lote
app.post('/clientes/:id/mapeamento-tags', express.json(), async (req, res) => {
  try {
    const clienteId = parseInt(req.params.id);
    const { mapeamentos } = req.body;

    if (!mapeamentos || !Array.isArray(mapeamentos) || mapeamentos.length === 0) {
      return res.status(400).json({ error: 'Array de mapeamentos é obrigatório' });
    }

    const niveisValidos = ['checkout', 'boleto', 'pagina_vendas', 'captura'];
    for (const m of mapeamentos) {
      if (!m.tag_original || !m.nivel_intencao) {
        return res.status(400).json({ error: 'Cada mapeamento deve ter tag_original e nivel_intencao' });
      }
      if (!niveisValidos.includes(m.nivel_intencao)) {
        return res.status(400).json({
          error: `nivel_intencao inválido: "${m.nivel_intencao}". Valores aceitos: ${niveisValidos.join(', ')}`
        });
      }
    }

    await priorizacaoService.salvarMapeamentoTags(clienteId, mapeamentos);

    res.json({
      success: true,
      total_salvos: mapeamentos.length,
      mensagem: 'Mapeamento de tags salvo com sucesso!'
    });

  } catch (error) {
    console.error('Erro ao salvar mapeamento de tags:', error);
    res.status(500).json({ error: error.message });
  }
});

// ========== ENDPOINT TEMPORÁRIO: CORRIGIR STATUS DE CAMPANHAS ==========
app.post('/admin/fix-campanhas-status', express.json(), async (req, res) => {
  console.log('🔧 Iniciando correção de status de campanhas...');

  try {
    // 1. Buscar campanhas em "em_andamento" com todos os jobs processados
    const campanhasParaCorrigir = await new Promise((resolve, reject) => {
      db.all(
        `SELECT
          c.id,
          c.nome,
          c.status,
          COUNT(j.id) as total_jobs,
          COUNT(CASE WHEN j.status IN ('pending', 'processing') THEN 1 END) as jobs_pendentes,
          COUNT(CASE WHEN j.status = 'completed' THEN 1 END) as jobs_concluidos,
          COUNT(CASE WHEN j.status = 'failed' THEN 1 END) as jobs_falhos
         FROM campanhas c
         LEFT JOIN jobs j ON c.id = j.campanha_id
         WHERE c.status = 'em_andamento'
         GROUP BY c.id
         HAVING COUNT(CASE WHEN j.status IN ('pending', 'processing') THEN 1 END) = 0
            AND COUNT(j.id) > 0
         ORDER BY c.id DESC`,
        [],
        (err, rows) => {
          if (err) reject(err);
          else resolve(rows || []);
        }
      );
    });

    if (campanhasParaCorrigir.length === 0) {
      return res.json({
        sucesso: true,
        mensagem: 'Nenhuma campanha precisa de correção',
        campanhas_corrigidas: 0,
        detalhes: []
      });
    }

    console.log(`📋 Encontradas ${campanhasParaCorrigir.length} campanhas para corrigir`);

    // 2. Atualizar campanhas
    const ids = campanhasParaCorrigir.map(c => c.id);
    const placeholders = ids.map(() => '?').join(',');

    const resultado = await new Promise((resolve, reject) => {
      db.run(
        `UPDATE campanhas SET status = 'concluida' WHERE id IN (${placeholders})`,
        ids,
        function(err) {
          if (err) reject(err);
          else resolve({ changes: this.changes || ids.length });
        }
      );
    });

    console.log(`✅ ${resultado.changes} campanhas atualizadas com sucesso`);

    res.json({
      sucesso: true,
      mensagem: `${resultado.changes} campanhas atualizadas com sucesso`,
      campanhas_corrigidas: resultado.changes,
      detalhes: campanhasParaCorrigir.map(c => ({
        id: c.id,
        nome: c.nome,
        total_jobs: c.total_jobs,
        concluidos: c.jobs_concluidos,
        falhos: c.jobs_falhos
      }))
    });

  } catch (error) {
    console.error('❌ Erro ao corrigir campanhas:', error);
    res.status(500).json({
      sucesso: false,
      erro: error.message
    });
  }
});

app.listen(port, () => {
  console.log(`Servidor rodando na porta ${port}`);
});