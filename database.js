require('dotenv').config();
const { Pool } = require('pg');
const sqlite3 = require('sqlite3').verbose();

// Detectar qual banco usar baseado na variável DATABASE_URL
const usePostgres = !!process.env.DATABASE_URL;

console.log('==================================================');
console.log('📊 CONFIGURAÇÃO DO BANCO DE DADOS');
console.log('==================================================');
console.log('DATABASE_URL existe?', !!process.env.DATABASE_URL);
console.log('NODE_ENV:', process.env.NODE_ENV || 'não definido');
console.log('Banco selecionado:', usePostgres ? 'PostgreSQL' : 'SQLite');
console.log('==================================================');

let db;
let pool;

if (usePostgres) {
  // ========== POSTGRESQL (PRODUÇÃO - RAILWAY) ==========
  console.log('🐘 Usando PostgreSQL (Produção)');
  console.log('URL do banco:', process.env.DATABASE_URL.substring(0, 30) + '...');

  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    max: 20,                          // Máximo de 20 conexões no pool
    idleTimeoutMillis: 30000,         // Fechar conexões ociosas após 30s
    connectionTimeoutMillis: 10000,   // Timeout de 10s para estabelecer conexão
    keepAlive: true,                  // Manter conexões vivas
    keepAliveInitialDelayMillis: 10000 // Delay inicial de 10s para keep-alive
  });

  // Handlers de erro do pool
  pool.on('error', (err, client) => {
    console.error('❌ Erro inesperado no pool de conexões PostgreSQL:', err.message);
    console.error('Stack:', err.stack);
  });

  pool.on('connect', (client) => {
    console.log('🔌 Nova conexão estabelecida no pool PostgreSQL');
  });

  pool.on('remove', (client) => {
    console.log('🔌 Conexão removida do pool PostgreSQL');
  });

  // Testar conexão
  pool.connect((err, client, release) => {
    if (err) {
      console.error('❌ ERRO CRÍTICO ao conectar ao PostgreSQL:', err.message);
      console.error('Stack:', err.stack);
    } else {
      console.log('✅ Conectado ao PostgreSQL com sucesso!');
      console.log('📍 Host:', client.host);
      console.log('📍 Database:', client.database);
      release();
    }
  });

  // Criar tabelas se não existirem
  const initTables = async () => {
    try {
      // Tabela de clientes
      await pool.query(`
        CREATE TABLE IF NOT EXISTS clientes (
          id SERIAL PRIMARY KEY,
          nome TEXT NOT NULL,
          phone_number_id TEXT NOT NULL,
          token TEXT,
          email TEXT,
          observacoes TEXT,
          ativo INTEGER DEFAULT 1,
          data_criacao TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Tabela de campanhas
      await pool.query(`
        CREATE TABLE IF NOT EXISTS campanhas (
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
          status TEXT DEFAULT 'em_andamento'
        )
      `);

      // Tabela de mensagens
      await pool.query(`
        CREATE TABLE IF NOT EXISTS mensagens (
          id SERIAL PRIMARY KEY,
          campanha_id INTEGER NOT NULL,
          nome_cliente TEXT,
          telefone TEXT NOT NULL,
          mensagem_enviada TEXT,
          status TEXT DEFAULT 'pendente',
          data_envio TIMESTAMP,
          data_resposta TIMESTAMP,
          resposta_cliente TEXT,
          resposta_automatica_enviada INTEGER DEFAULT 0,
          data_resposta_automatica TIMESTAMP,
          contato_loja TEXT,
          erro_descricao TEXT,
          FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
        )
      `);

      // Tabela de webhook logs
      await pool.query(`
        CREATE TABLE IF NOT EXISTS webhook_logs (
          id SERIAL PRIMARY KEY,
          payload TEXT NOT NULL,
          data_recebimento TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          processado INTEGER DEFAULT 0
        )
      `);

      // Tabela de opt-outs
      await pool.query(`
        CREATE TABLE IF NOT EXISTS opt_outs (
          id SERIAL PRIMARY KEY,
          telefone TEXT NOT NULL,
          nome_cliente TEXT,
          cliente_id INTEGER NOT NULL,
          data_optout TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          ativo INTEGER DEFAULT 1,
          data_reativacao TIMESTAMP,
          UNIQUE(telefone, cliente_id)
        )
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_optout_lookup ON opt_outs(telefone, cliente_id, ativo)
      `);

      // Adicionar coluna higienizados em campanhas (se não existir)
      try {
        await pool.query(`
          ALTER TABLE campanhas ADD COLUMN IF NOT EXISTS higienizados INTEGER DEFAULT 0
        `);
      } catch (e) {
        // Coluna já existe, ignorar
      }

      // Adicionar coluna contato_loja em clientes (se não existir)
      try {
        await pool.query(`
          ALTER TABLE clientes ADD COLUMN IF NOT EXISTS contato_loja TEXT
        `);
      } catch (e) {
        // Coluna já existe, ignorar
      }

      // Adicionar coluna waba_id em clientes (se não existir)
      try {
        await pool.query(`
          ALTER TABLE clientes ADD COLUMN IF NOT EXISTS waba_id TEXT
        `);
      } catch (e) {
        // Coluna já existe, ignorar
      }

      // Tabela de priorizações
      await pool.query(`
        CREATE TABLE IF NOT EXISTS priorizacoes (
          id SERIAL PRIMARY KEY,
          cliente_id INTEGER,
          nome TEXT NOT NULL,
          data_criacao TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          total_clientes_entrada INTEGER DEFAULT 0,
          total_clientes_elegiveis INTEGER DEFAULT 0,
          total_clientes_excluidos INTEGER DEFAULT 0,
          status TEXT DEFAULT 'processando',
          modo_scoring TEXT DEFAULT 'completo',
          dados_faltantes TEXT,
          arquivo_entrada_url TEXT,
          arquivo_saida_url TEXT,
          arquivo_disparo_url TEXT,
          FOREIGN KEY (cliente_id) REFERENCES clientes(id)
        )
      `);

      // Adicionar colunas modo_scoring e dados_faltantes se não existirem (migração)
      try {
        await pool.query(`ALTER TABLE priorizacoes ADD COLUMN IF NOT EXISTS modo_scoring TEXT DEFAULT 'completo'`);
        await pool.query(`ALTER TABLE priorizacoes ADD COLUMN IF NOT EXISTS dados_faltantes TEXT`);
      } catch (e) {
        // Colunas já existem
      }

      // Tabela de resultados de priorização (infoprodutos)
      await pool.query(`
        CREATE TABLE IF NOT EXISTS priorizacao_resultados (
          id SERIAL PRIMARY KEY,
          priorizacao_id INTEGER NOT NULL,
          id_lead TEXT,
          nome TEXT,
          telefone TEXT,
          email TEXT,
          tags TEXT,
          data_captura TEXT,
          data_ultima_acao TEXT,
          engajamento_raw INTEGER,
          origem TEXT,
          produto TEXT,
          elegivel INTEGER DEFAULT 0,
          motivo_exclusao TEXT,
          nivel_intencao TEXT,
          intencao_score REAL,
          engajamento_score REAL,
          recencia_score REAL,
          score_final REAL,
          prioridade TEXT,
          dados_originais TEXT,
          FOREIGN KEY (priorizacao_id) REFERENCES priorizacoes(id)
        )
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_priorizacao_resultado_elegivel ON priorizacao_resultados(priorizacao_id, elegivel)
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_priorizacao_resultado_score ON priorizacao_resultados(priorizacao_id, score_final DESC)
      `);

      // Tabela de mapeamento de tags (infoprodutos)
      await pool.query(`
        CREATE TABLE IF NOT EXISTS mapeamento_tags (
          id SERIAL PRIMARY KEY,
          cliente_id INTEGER NOT NULL,
          tag_original TEXT NOT NULL,
          nivel_intencao TEXT NOT NULL CHECK (nivel_intencao IN ('checkout', 'boleto', 'pagina_vendas', 'captura')),
          criado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(cliente_id, tag_original),
          FOREIGN KEY (cliente_id) REFERENCES clientes(id)
        )
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_mapeamento_tags_cliente ON mapeamento_tags(cliente_id)
      `);

      // ========== TABELAS DE FILA DE TRABALHO ==========

      // Tabela de controle da fila
      await pool.query(`
        CREATE TABLE IF NOT EXISTS controle_fila (
          id INTEGER PRIMARY KEY DEFAULT 1,
          status VARCHAR(20) DEFAULT 'ativa',
          motivo_pausa TEXT,
          pausada_em TIMESTAMP,
          retomada_em TIMESTAMP,
          cliente_id_afetado INTEGER,
          CHECK (id = 1)
        )
      `);

      // Inserir registro único de controle se não existir
      await pool.query(`
        INSERT INTO controle_fila (id, status)
        SELECT 1, 'ativa'
        WHERE NOT EXISTS (SELECT 1 FROM controle_fila WHERE id = 1)
      `);

      // Tabela de jobs (mensagens na fila)
      await pool.query(`
        CREATE TABLE IF NOT EXISTS jobs (
          id SERIAL PRIMARY KEY,
          campanha_id INTEGER NOT NULL,
          cliente_id INTEGER,
          tipo VARCHAR(50) DEFAULT 'envio_whatsapp',
          dados TEXT NOT NULL,
          status VARCHAR(20) DEFAULT 'pending',
          tentativas INTEGER DEFAULT 0,
          max_tentativas INTEGER DEFAULT 3,
          erro TEXT,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          processado_em TIMESTAMP,
          prioridade INTEGER DEFAULT 10,
          FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
        )
      `);

      // Índices para performance da fila
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, criado_em)
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_jobs_campanha ON jobs(campanha_id)
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_jobs_processamento ON jobs(status, tentativas, prioridade)
      `);

      console.log('✅ Tabelas PostgreSQL inicializadas (incluindo fila de trabalho)');
    } catch (error) {
      console.error('❌ Erro ao criar tabelas PostgreSQL:', error);
    }
  };

  initTables();

  // Wrapper de compatibilidade para manter a mesma interface do SQLite
  db = {
    run: (sql, params, callback) => {
      // Converter placeholders ? para $1, $2, etc
      let paramIndex = 1;
      let pgSql = sql.replace(/\?/g, () => `$${paramIndex++}`);

      // Se for INSERT e não tiver RETURNING, adicionar RETURNING id
      if (pgSql.toUpperCase().includes('INSERT INTO') && !pgSql.toUpperCase().includes('RETURNING')) {
        pgSql = pgSql.trim();
        if (pgSql.endsWith(';')) {
          pgSql = pgSql.slice(0, -1);
        }
        pgSql += ' RETURNING id';
      }

      pool.query(pgSql, params)
        .then(result => {
          if (callback) {
            // Simular contexto do SQLite com lastID
            const context = {
              lastID: result.rows[0]?.id || result.rowCount,
              changes: result.rowCount
            };
            // Passar o resultado completo como segundo argumento para queries com RETURNING
            callback.call(context, null, result);
          }
        })
        .catch(err => {
          if (callback) callback(err);
          else console.error('Erro na query:', err);
        });
    },

    get: (sql, params, callback) => {
      let paramIndex = 1;
      const pgSql = sql.replace(/\?/g, () => `$${paramIndex++}`);

      pool.query(pgSql, params)
        .then(result => {
          if (callback) callback(null, result.rows[0]);
        })
        .catch(err => {
          if (callback) callback(err);
          else console.error('Erro na query:', err);
        });
    },

    all: (sql, params, callback) => {
      let paramIndex = 1;
      const pgSql = sql.replace(/\?/g, () => `$${paramIndex++}`);

      pool.query(pgSql, params)
        .then(result => {
          if (callback) callback(null, result.rows);
        })
        .catch(err => {
          if (callback) callback(err);
          else console.error('Erro na query:', err);
        });
    }
  };

} else {
  // ========== SQLITE (DESENVOLVIMENTO LOCAL) ==========
  console.log('💾 Usando SQLite (Desenvolvimento Local)');

  db = new sqlite3.Database('./disparador.db');

  // Criar tabelas se não existirem
  db.serialize(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS campanhas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nome TEXT NOT NULL,
        cliente TEXT,
        cliente_id INTEGER,
        template TEXT,
        data_criacao TEXT NOT NULL,
        total_mensagens INTEGER DEFAULT 0,
        enviados INTEGER DEFAULT 0,
        erros INTEGER DEFAULT 0,
        respondidos INTEGER DEFAULT 0,
        status TEXT DEFAULT 'em_andamento'
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS mensagens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campanha_id INTEGER NOT NULL,
        nome_cliente TEXT,
        telefone TEXT NOT NULL,
        mensagem_enviada TEXT,
        status TEXT DEFAULT 'pendente',
        data_envio TEXT,
        data_resposta TEXT,
        resposta_cliente TEXT,
        resposta_automatica_enviada INTEGER DEFAULT 0,
        data_resposta_automatica TEXT,
        contato_loja TEXT,
        erro_descricao TEXT,
        FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS webhook_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT NOT NULL,
        data_recebimento TEXT NOT NULL,
        processado INTEGER DEFAULT 0
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS opt_outs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telefone TEXT NOT NULL,
        nome_cliente TEXT,
        cliente_id INTEGER NOT NULL,
        data_optout TEXT NOT NULL,
        ativo INTEGER DEFAULT 1,
        data_reativacao TEXT,
        UNIQUE(telefone, cliente_id)
      )
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_optout_lookup ON opt_outs(telefone, cliente_id, ativo)
    `);

    // Adicionar coluna higienizados em campanhas (se não existir)
    db.run(`
      PRAGMA table_info(campanhas)
    `, [], (err, rows) => {
      if (!err) {
        db.run(`ALTER TABLE campanhas ADD COLUMN higienizados INTEGER DEFAULT 0`, (alterErr) => {
          // Ignorar erro se coluna já existir
        });
      }
    });

    // Adicionar coluna contato_loja em clientes (se não existir)
    db.run(`
      PRAGMA table_info(clientes)
    `, [], (err, rows) => {
      if (!err) {
        db.run(`ALTER TABLE clientes ADD COLUMN contato_loja TEXT`, (alterErr) => {
          // Ignorar erro se coluna já existir
        });
      }
    });

    // Adicionar coluna waba_id em clientes (se não existir)
    db.run(`ALTER TABLE clientes ADD COLUMN waba_id TEXT`, (alterErr) => {
      // Ignorar erro se coluna já existir
    });

    db.run(`
      CREATE TABLE IF NOT EXISTS clientes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nome TEXT NOT NULL,
        phone_number_id TEXT NOT NULL,
        token TEXT,
        email TEXT,
        observacoes TEXT,
        contato_loja TEXT,
        waba_id TEXT,
        ativo INTEGER DEFAULT 1,
        data_criacao TEXT NOT NULL
      )
    `);

    db.run(`
      CREATE TABLE IF NOT EXISTS priorizacoes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cliente_id INTEGER,
        nome TEXT NOT NULL,
        data_criacao TEXT NOT NULL,
        total_clientes_entrada INTEGER DEFAULT 0,
        total_clientes_elegiveis INTEGER DEFAULT 0,
        total_clientes_excluidos INTEGER DEFAULT 0,
        status TEXT DEFAULT 'processando',
        modo_scoring TEXT DEFAULT 'completo',
        dados_faltantes TEXT,
        arquivo_entrada_url TEXT,
        arquivo_saida_url TEXT,
        arquivo_disparo_url TEXT,
        FOREIGN KEY (cliente_id) REFERENCES clientes(id)
      )
    `);

    // Adicionar colunas modo_scoring e dados_faltantes se não existirem (migração)
    db.run(`ALTER TABLE priorizacoes ADD COLUMN modo_scoring TEXT DEFAULT 'completo'`, () => {});
    db.run(`ALTER TABLE priorizacoes ADD COLUMN dados_faltantes TEXT`, () => {});

    db.run(`
      CREATE TABLE IF NOT EXISTS priorizacao_resultados (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        priorizacao_id INTEGER NOT NULL,
        id_lead TEXT,
        nome TEXT,
        telefone TEXT,
        email TEXT,
        tags TEXT,
        data_captura TEXT,
        data_ultima_acao TEXT,
        engajamento_raw INTEGER,
        origem TEXT,
        produto TEXT,
        elegivel INTEGER DEFAULT 0,
        motivo_exclusao TEXT,
        nivel_intencao TEXT,
        intencao_score REAL,
        engajamento_score REAL,
        recencia_score REAL,
        score_final REAL,
        prioridade TEXT,
        dados_originais TEXT,
        FOREIGN KEY (priorizacao_id) REFERENCES priorizacoes(id)
      )
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_priorizacao_resultado_elegivel ON priorizacao_resultados(priorizacao_id, elegivel)
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_priorizacao_resultado_score ON priorizacao_resultados(priorizacao_id, score_final DESC)
    `);

    // Tabela de mapeamento de tags (infoprodutos)
    db.run(`
      CREATE TABLE IF NOT EXISTS mapeamento_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cliente_id INTEGER NOT NULL,
        tag_original TEXT NOT NULL,
        nivel_intencao TEXT NOT NULL CHECK (nivel_intencao IN ('checkout', 'boleto', 'pagina_vendas', 'captura')),
        criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(cliente_id, tag_original),
        FOREIGN KEY (cliente_id) REFERENCES clientes(id)
      )
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_mapeamento_tags_cliente ON mapeamento_tags(cliente_id)
    `);

    // ========== TABELAS DE FILA DE TRABALHO ==========

    // Tabela de controle da fila
    db.run(`
      CREATE TABLE IF NOT EXISTS controle_fila (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT DEFAULT 'ativa',
        motivo_pausa TEXT,
        pausada_em TEXT,
        retomada_em TEXT,
        cliente_id_afetado INTEGER
      )
    `);

    // Inserir registro único de controle se não existir
    db.run(`
      INSERT OR IGNORE INTO controle_fila (id, status) VALUES (1, 'ativa')
    `);

    // Tabela de jobs (mensagens na fila)
    db.run(`
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campanha_id INTEGER NOT NULL,
        cliente_id INTEGER,
        tipo TEXT DEFAULT 'envio_whatsapp',
        dados TEXT NOT NULL,
        status TEXT DEFAULT 'pending',
        tentativas INTEGER DEFAULT 0,
        max_tentativas INTEGER DEFAULT 3,
        erro TEXT,
        criado_em TEXT DEFAULT CURRENT_TIMESTAMP,
        processado_em TEXT,
        prioridade INTEGER DEFAULT 10,
        FOREIGN KEY (campanha_id) REFERENCES campanhas(id)
      )
    `);

    // Índices para performance da fila
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, criado_em)
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_jobs_campanha ON jobs(campanha_id)
    `);

    db.run(`
      CREATE INDEX IF NOT EXISTS idx_jobs_processamento ON jobs(status, tentativas, prioridade)
    `);

    console.log('✅ Banco de dados SQLite inicializado (incluindo fila de trabalho)');
  });
}

module.exports = db;
module.exports.usePostgres = usePostgres;
module.exports.pool = pool;
