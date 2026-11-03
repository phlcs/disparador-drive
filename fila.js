const db = require('./database');
const whatsapp = require('./whatsapp');
const { usePostgres } = require('./database');

// ========== CONFIGURAÇÃO DA FILA ==========
const WORKERS_PARALELOS = 3;  // Processa 3 jobs simultaneamente (reduzido para evitar race condition)
const DELAY_ENTRE_JOBS = 500; // 500ms entre cada envio
const POLL_INTERVAL = 1000;   // Verifica fila a cada 1s

// Workers ativos
let workers = [];
let filaAtiva = true;

// ========== FUNÇÕES AUXILIARES ==========

// Normalizar telefone para comparação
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

// Detectar se erro é de pagamento da Meta
function isErroPagamentoMeta(erro) {
  if (!erro) return false;

  const codigosPagamento = [
    131031, // Spending limit reached
    131056, // Payment issue
    368,    // Temporarily blocked
    2388084, // Subcode: spending limit
    2388112  // Subcode: payment method
  ];

  // Verificar código de erro
  const errorCode = erro.codigoErro || erro.codigo;

  // Verificar na mensagem de erro
  const mensagemErro = (erro.erro || erro.mensagem || erro.message || '').toLowerCase();
  const palavrasChavePagamento = [
    'payment',
    'spending limit',
    'limite de gastos',
    'cartão',
    'cobrança',
    'billing'
  ];

  return codigosPagamento.includes(errorCode) ||
         palavrasChavePagamento.some(palavra => mensagemErro.includes(palavra));
}

// ========== GERENCIAMENTO DE FILA ==========

// Verificar se fila está pausada
async function filaEstaPausada() {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM controle_fila WHERE id = 1',
      [],
      (err, row) => {
        if (err) {
          console.error('Erro ao verificar status da fila:', err);
          reject(err);
        } else {
          resolve(row && row.status === 'pausada');
        }
      }
    );
  });
}

// Pausar fila
async function pausarFila(motivo, clienteId = null) {
  return new Promise((resolve, reject) => {
    const agora = new Date().toISOString();

    db.run(
      `UPDATE controle_fila
       SET status = 'pausada',
           motivo_pausa = ?,
           pausada_em = ?,
           cliente_id_afetado = ?
       WHERE id = 1`,
      [motivo, agora, clienteId],
      (err) => {
        if (err) {
          console.error('❌ Erro ao pausar fila:', err);
          reject(err);
        } else {
          console.log('⏸️  FILA PAUSADA:', motivo);
          filaAtiva = false;
          resolve(true);
        }
      }
    );
  });
}

// Retomar fila
async function retomarFila() {
  return new Promise((resolve, reject) => {
    const agora = new Date().toISOString();

    db.run(
      `UPDATE controle_fila
       SET status = 'ativa',
           motivo_pausa = NULL,
           retomada_em = ?,
           cliente_id_afetado = NULL
       WHERE id = 1`,
      [agora],
      (err) => {
        if (err) {
          console.error('❌ Erro ao retomar fila:', err);
          reject(err);
        } else {
          console.log('▶️  FILA RETOMADA');
          filaAtiva = true;
          resolve(true);
        }
      }
    );
  });
}

// Obter status da fila
async function obterStatusFila() {
  return new Promise((resolve, reject) => {
    // Buscar controle
    db.get('SELECT * FROM controle_fila WHERE id = 1', [], (err, controle) => {
      if (err) {
        reject(err);
        return;
      }

      // Buscar estatísticas dos jobs
      db.get(
        `SELECT
          COUNT(CASE WHEN status = 'pending' THEN 1 END) as aguardando,
          COUNT(CASE WHEN status = 'processing' THEN 1 END) as processando,
          COUNT(CASE WHEN status = 'completed' THEN 1 END) as concluidos,
          COUNT(CASE WHEN status = 'failed' THEN 1 END) as falhas
         FROM jobs`,
        [],
        (err, stats) => {
          if (err) {
            reject(err);
          } else {
            resolve({
              pausada: controle.status === 'pausada',
              motivo_pausa: controle.motivo_pausa,
              pausada_em: controle.pausada_em,
              retomada_em: controle.retomada_em,
              aguardando: stats.aguardando || 0,
              processando: stats.processando || 0,
              concluidos: stats.concluidos || 0,
              falhas: stats.falhas || 0,
              total: (stats.aguardando || 0) + (stats.processando || 0) + (stats.concluidos || 0) + (stats.falhas || 0)
            });
          }
        }
      );
    });
  });
}

// Adicionar job na fila
async function adicionarJob(campanhaId, clienteId, dados) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO jobs (campanha_id, cliente_id, tipo, dados, status, prioridade)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        campanhaId,
        clienteId,
        'envio_whatsapp',
        JSON.stringify(dados),
        'pending',
        10 // Prioridade padrão
      ],
      function(err) {
        if (err) {
          reject(err);
        } else {
          resolve(this.lastID);
        }
      }
    );
  });
}

// Buscar e marcar job como processando (OPERAÇÃO ATÔMICA)
async function buscarEReservarJob(workerId) {
  return new Promise((resolve, reject) => {
    const timestampReserva = new Date().toISOString();

    if (usePostgres) {
      // PostgreSQL: Usar FOR UPDATE SKIP LOCKED (solução ideal para filas)
      const { pool } = require('./database');

      pool.query(
        `UPDATE jobs
         SET status = 'processing',
             processado_em = $1
         WHERE id = (
           SELECT id FROM jobs
           WHERE status = 'pending'
           AND tentativas < max_tentativas
           ORDER BY prioridade ASC, criado_em ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [timestampReserva]
      )
      .then(result => {
        const job = result.rows[0];
        if (!job) {
          resolve(null);
        } else {
          console.log(`🔒 Worker ${workerId} reservou job ${job.id} atomicamente (PostgreSQL)`);
          resolve(job);
        }
      })
      .catch(err => reject(err));

    } else {
      // SQLite: Usar UPDATE com subquery (melhor esforço)
      db.run(
        `UPDATE jobs
         SET status = 'processing',
             processado_em = ?
         WHERE id = (
           SELECT id FROM jobs
           WHERE status = 'pending'
           AND tentativas < max_tentativas
           ORDER BY prioridade ASC, criado_em ASC
           LIMIT 1
         )`,
        [timestampReserva],
        function(err) {
          if (err) {
            reject(err);
            return;
          }

          // Se atualizou alguma linha, buscar o job
          if (this.changes > 0) {
            db.get(
              `SELECT * FROM jobs WHERE status = 'processing' AND processado_em = ? LIMIT 1`,
              [timestampReserva],
              (err, job) => {
                if (err) {
                  reject(err);
                } else if (job) {
                  console.log(`🔒 Worker ${workerId} reservou job ${job.id} (SQLite)`);
                  resolve(job);
                } else {
                  resolve(null);
                }
              }
            );
          } else {
            // Nenhum job pendente
            resolve(null);
          }
        }
      );
    }
  });
}

// Verificar e finalizar campanha se todos os jobs foram processados
async function verificarEFinalizarCampanha(campanhaId) {
  return new Promise((resolve, reject) => {
    // Buscar estatísticas dos jobs da campanha
    db.get(
      `SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) as concluidos,
        COUNT(CASE WHEN status = 'failed' THEN 1 END) as falhos,
        COUNT(CASE WHEN status = 'pending' OR status = 'processing' THEN 1 END) as pendentes
       FROM jobs
       WHERE campanha_id = ?`,
      [campanhaId],
      (err, stats) => {
        if (err) {
          console.error(`❌ Erro ao verificar campanha ${campanhaId}:`, err);
          reject(err);
          return;
        }

        // Verificar se todos os jobs foram processados
        const todosProcessados = stats.pendentes === 0 && stats.total > 0;

        if (todosProcessados) {
          console.log(`🏁 Campanha ${campanhaId}: Todos os ${stats.total} jobs processados (${stats.concluidos} sucesso, ${stats.falhos} falhas)`);

          // Atualizar status da campanha para 'concluida'
          db.run(
            `UPDATE campanhas SET status = 'concluida' WHERE id = ?`,
            [campanhaId],
            (err) => {
              if (err) {
                console.error(`❌ Erro ao finalizar campanha ${campanhaId}:`, err);
                reject(err);
              } else {
                console.log(`✅ Campanha ${campanhaId} finalizada com sucesso!`);
                resolve(true);
              }
            }
          );
        } else {
          // Ainda há jobs pendentes
          resolve(false);
        }
      }
    );
  });
}

// Marcar job como concluído
async function marcarJobConcluido(jobId) {
  return new Promise((resolve, reject) => {
    const agora = new Date().toISOString();

    // Primeiro buscar a campanha_id do job
    db.get('SELECT campanha_id FROM jobs WHERE id = ?', [jobId], (err, job) => {
      if (err) {
        reject(err);
        return;
      }

      // Marcar como concluído
      db.run(
        'UPDATE jobs SET status = ?, processado_em = ? WHERE id = ?',
        ['completed', agora, jobId],
        async (err) => {
          if (err) {
            reject(err);
          } else {
            // Verificar se deve finalizar a campanha
            if (job && job.campanha_id) {
              try {
                await verificarEFinalizarCampanha(job.campanha_id);
              } catch (error) {
                console.error('⚠️  Erro ao verificar finalização da campanha:', error);
              }
            }
            resolve(true);
          }
        }
      );
    });
  });
}

// Marcar job como falho e incrementar tentativas
async function marcarJobFalho(jobId, erro) {
  return new Promise((resolve, reject) => {
    // Primeiro buscar a campanha_id do job
    db.get('SELECT campanha_id, tentativas, max_tentativas FROM jobs WHERE id = ?', [jobId], (err, job) => {
      if (err) {
        reject(err);
        return;
      }

      db.run(
        `UPDATE jobs
         SET status = CASE
           WHEN tentativas + 1 >= max_tentativas THEN 'failed'
           ELSE 'pending'
         END,
         tentativas = tentativas + 1,
         erro = ?
         WHERE id = ?`,
        [erro, jobId],
        async (err) => {
          if (err) {
            reject(err);
          } else {
            // Se o job foi marcado como 'failed' definitivamente, verificar finalização da campanha
            if (job && job.campanha_id && (job.tentativas + 1 >= job.max_tentativas)) {
              try {
                await verificarEFinalizarCampanha(job.campanha_id);
              } catch (error) {
                console.error('⚠️  Erro ao verificar finalização da campanha:', error);
              }
            }
            resolve(true);
          }
        }
      );
    });
  });
}

// ========== WORKER DE PROCESSAMENTO ==========

async function processarJob(job) {
  const dados = JSON.parse(job.dados);
  const {
    telefone,
    nomeTemplate,
    idiomaTemplate,
    parametros,
    credenciais,
    usarWhatsAppReal,
    nomeCliente,
    botoesTemplate
  } = dados;

  console.log(`🔧 Processando job ${job.id} - Campanha: ${job.campanha_id}, Telefone: ${telefone}`);

  // Buscar contato_loja do cliente
  let contatoLoja = '';
  if (job.cliente_id) {
    const cliente = await new Promise((resolve, reject) => {
      db.get(
        'SELECT contato_loja FROM clientes WHERE id = ?',
        [job.cliente_id],
        (err, row) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });
    contatoLoja = cliente?.contato_loja || '';
    console.log(`📞 Contato loja do cliente ${job.cliente_id}: "${contatoLoja}"`);
  }

  try{
    // 🛡️ PROTEÇÃO CONTRA DUPLICAÇÃO: Verificar se já foi enviado
    const jaEnviado = await new Promise((resolve, reject) => {
      db.get(
        `SELECT id FROM mensagens
         WHERE campanha_id = ?
         AND telefone = ?
         AND status IN ('enviado', 'higienizado')
         LIMIT 1`,
        [job.campanha_id, telefone],
        (err, row) => {
          if (err) reject(err);
          else resolve(!!row);
        }
      );
    });

    if (jaEnviado) {
      console.log(`⚠️  DUPLICAÇÃO EVITADA: Telefone ${telefone} já recebeu mensagem na campanha ${job.campanha_id}`);
      return { sucesso: true, duplicado: true };
    }

    // Verificar opt-out antes de enviar
    if (job.cliente_id && telefone) {
      const telefoneNormalizado = normalizarTelefone(telefone);

      const optOut = await new Promise((resolve, reject) => {
        db.get(
          'SELECT * FROM opt_outs WHERE telefone = ? AND cliente_id = ? AND ativo = 1',
          [telefoneNormalizado, job.cliente_id],
          (err, row) => {
            if (err) reject(err);
            else resolve(row);
          }
        );
      });

      if (optOut) {
        // Registrar como higienizado
        await new Promise((resolve, reject) => {
          db.run(
            `INSERT INTO mensagens (campanha_id, nome_cliente, telefone, mensagem_enviada, status, data_envio, erro_descricao, contato_loja)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              job.campanha_id,
              nomeCliente || 'Sem nome',
              telefone,
              `Template: ${nomeTemplate}`,
              'higienizado',
              new Date().toISOString(),
              `Opt-out registrado em ${optOut.data_optout}`,
              contatoLoja
            ],
            (err) => {
              if (err) reject(err);
              else resolve(true);
            }
          );
        });

        // Atualizar contador de higienizados
        await new Promise((resolve) => {
          db.run(
            'UPDATE campanhas SET higienizados = higienizados + 1 WHERE id = ?',
            [job.campanha_id],
            () => resolve(true)
          );
        });

        console.log(`🧹 HIGIENIZADO: ${telefone} (opt-out)`);
        return { sucesso: true, higienizado: true };
      }
    }

    // Enviar mensagem
    let resultado;

    if (usarWhatsAppReal) {
      // Envio real via WhatsApp
      resultado = await whatsapp.enviarTemplate(
        telefone,
        nomeTemplate,
        idiomaTemplate,
        parametros,
        credenciais,
        dados.variaveisTemplate,
        botoesTemplate
      );
    } else {
      // Mock (simulação)
      await new Promise(resolve => setTimeout(resolve, 100));
      resultado = {
        sucesso: true,
        messageId: 'mock_' + Date.now(),
        telefone: telefone
      };
    }

    // Salvar resultado no banco
    const timestamp = new Date().toISOString();

    await new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO mensagens (campanha_id, nome_cliente, telefone, mensagem_enviada, status, data_envio, erro_descricao, contato_loja)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          job.campanha_id,
          nomeCliente || 'Sem nome',
          telefone,
          `Template: ${nomeTemplate}`,
          resultado.sucesso ? 'enviado' : 'erro',
          timestamp,
          resultado.erro || null,
          contatoLoja
        ],
        (err) => {
          if (err) reject(err);
          else resolve(true);
        }
      );
    });

    // Atualizar contadores da campanha
    if (resultado.sucesso) {
      await new Promise((resolve) => {
        db.run(
          'UPDATE campanhas SET enviados = enviados + 1 WHERE id = ?',
          [job.campanha_id],
          () => resolve(true)
        );
      });
    } else {
      await new Promise((resolve) => {
        db.run(
          'UPDATE campanhas SET erros = erros + 1 WHERE id = ?',
          [job.campanha_id],
          () => resolve(true)
        );
      });

      // 🚨 VERIFICAR SE É ERRO DE PAGAMENTO
      if (isErroPagamentoMeta(resultado)) {
        console.error('🚨 ERRO DE PAGAMENTO DETECTADO!');
        console.error('Erro:', resultado.erro);
        console.error('Código:', resultado.codigoErro);

        // PAUSAR FILA IMEDIATAMENTE
        await pausarFila('ERRO_PAGAMENTO_META', job.cliente_id);

        // Lançar erro para marcar job como falho
        throw new Error(`PAGAMENTO_BLOQUEADO: ${resultado.erro}`);
      }
    }

    return resultado;

  } catch (error) {
    console.error('❌ Erro ao processar job:', error.message);
    throw error;
  }
}

// Worker individual
async function iniciarWorker(workerId) {
  console.log(`🔧 Worker ${workerId} iniciado`);

  while (true) {
    try {
      // Verificar se fila está pausada
      const pausada = await filaEstaPausada();

      if (pausada) {
        await new Promise(resolve => setTimeout(resolve, 5000)); // Espera 5s
        continue;
      }

      // Buscar E reservar job atomicamente (previne duplicação)
      const job = await buscarEReservarJob(workerId);

      if (!job) {
        // Sem jobs pendentes, espera um pouco
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL));
        continue;
      }

      console.log(`📤 Worker ${workerId} reservou e está processando job ${job.id}`);

      // Processar job
      try {
        await processarJob(job);
        await marcarJobConcluido(job.id);
        console.log(`✅ Worker ${workerId} concluiu job ${job.id}`);
      } catch (error) {
        await marcarJobFalho(job.id, error.message);
        console.error(`❌ Worker ${workerId} falhou job ${job.id}:`, error.message);
      }

      // Delay entre jobs
      await new Promise(resolve => setTimeout(resolve, DELAY_ENTRE_JOBS));

    } catch (error) {
      console.error(`❌ Erro no worker ${workerId}:`, error);
      await new Promise(resolve => setTimeout(resolve, 5000)); // Espera 5s antes de tentar novamente
    }
  }
}

// Iniciar todos os workers
function iniciarWorkers() {
  console.log(`🚀 Iniciando ${WORKERS_PARALELOS} workers...`);

  for (let i = 1; i <= WORKERS_PARALELOS; i++) {
    const workerPromise = iniciarWorker(i);
    workers.push(workerPromise);
  }

  console.log(`✅ ${WORKERS_PARALELOS} workers ativos`);
}

// ========== ESTATÍSTICAS DA CAMPANHA ==========

async function obterEstatisticasCampanha(campanhaId) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT
        COUNT(CASE WHEN status = 'pending' THEN 1 END) as na_fila,
        COUNT(CASE WHEN status = 'processing' THEN 1 END) as processando,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) as concluidos,
        COUNT(CASE WHEN status = 'failed' THEN 1 END) as falhas
       FROM jobs
       WHERE campanha_id = ?`,
      [campanhaId],
      (err, stats) => {
        if (err) {
          reject(err);
        } else {
          // Buscar também dados da campanha
          db.get(
            'SELECT * FROM campanhas WHERE id = ?',
            [campanhaId],
            (err, campanha) => {
              if (err) {
                reject(err);
              } else {
                resolve({
                  ...stats,
                  campanha
                });
              }
            }
          );
        }
      }
    );
  });
}

// ========== EXPORTS ==========

module.exports = {
  iniciarWorkers,
  pausarFila,
  retomarFila,
  obterStatusFila,
  adicionarJob,
  obterEstatisticasCampanha,
  isErroPagamentoMeta
};
