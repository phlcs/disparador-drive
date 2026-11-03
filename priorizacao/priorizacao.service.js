/**
 * Serviço de priorização de leads — Modelo Infoprodutos
 * Gerencia lógica de negócio e interação com banco de dados
 */

const XLSX = require('xlsx');
const db = require('../database');

/**
 * Processa arquivo Excel/CSV e retorna dados parseados
 * @param {Buffer} fileBuffer - Buffer do arquivo
 * @param {string} fileName - Nome do arquivo
 * @returns {Object} { dados: Array, colunas: Array, tagsUnicas: string[] }
 */
function processarArquivo(fileBuffer, fileName) {
  try {
    const workbook = XLSX.read(fileBuffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const dados = XLSX.utils.sheet_to_json(sheet, { defval: '' });

    if (!dados || dados.length === 0) {
      throw new Error('Arquivo vazio ou sem dados');
    }

    // Validar colunas obrigatórias
    const colunasObrigatorias = ['nome', 'telefone', 'data_captura'];

    const primeiroRegistro = dados[0];
    const colunasPresentes = Object.keys(primeiroRegistro).map(c => c.toLowerCase().trim());

    const colunasFaltando = colunasObrigatorias.filter(
      col => !colunasPresentes.includes(col)
    );

    if (colunasFaltando.length > 0) {
      throw new Error(
        `Colunas obrigatórias faltando: ${colunasFaltando.join(', ')}. Colunas esperadas: nome, telefone, data_captura`
      );
    }

    // Normalizar nomes das colunas
    const dadosNormalizados = dados.map(linha => {
      const linhaNormalizada = {};
      Object.keys(linha).forEach(coluna => {
        const colunaNormalizada = coluna.toLowerCase().trim().replace(/\s+/g, '_');
        linhaNormalizada[colunaNormalizada] = linha[coluna];
      });
      return linhaNormalizada;
    });

    // Extrair tags únicas
    const tagsSet = new Set();
    dadosNormalizados.forEach(d => {
      if (d.tags && d.tags.toString().trim()) {
        d.tags.toString().split('||').forEach(tag => {
          const t = tag.trim();
          if (t) tagsSet.add(t);
        });
      }
    });

    return {
      dados: dadosNormalizados,
      colunas: Object.keys(dadosNormalizados[0]),
      tagsUnicas: Array.from(tagsSet).sort()
    };

  } catch (error) {
    throw new Error(`Erro ao processar arquivo: ${error.message}`);
  }
}

/**
 * Cria uma nova priorização no banco
 * @param {number} clienteId - ID do cliente (produtor)
 * @param {string} nome - Nome da priorização
 * @param {number} totalEntrada - Total de leads no arquivo
 * @returns {Promise<number>} ID da priorização criada
 */
function criarPriorizacao(clienteId, nome, totalEntrada) {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO priorizacoes (
        cliente_id, nome, data_criacao, total_clientes_entrada, status
      ) VALUES (?, ?, ?, ?, ?)`,
      [
        clienteId,
        nome,
        new Date().toISOString(),
        totalEntrada,
        'upload_concluido'
      ],
      function(err) {
        if (err) reject(err);
        else resolve(this.lastID);
      }
    );
  });
}

/**
 * Salva leads processados no banco
 * @param {number} priorizacaoId - ID da priorização
 * @param {Array} leads - Array de leads
 * @returns {Promise<void>}
 */
async function salvarResultados(priorizacaoId, leads) {
  console.log(`💾 [PRIORIZACAO SERVICE] Salvando ${leads.length} leads em batches de 10...`);

  const BATCH_SIZE = 10;
  let savedCount = 0;

  for (let i = 0; i < leads.length; i += BATCH_SIZE) {
    const batch = leads.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(leads.length / BATCH_SIZE);

    const inserts = batch.map(lead => {
      return new Promise((res, rej) => {
        db.run(
          `INSERT INTO priorizacao_resultados (
            priorizacao_id, id_lead, nome, telefone, email, tags,
            data_captura, data_ultima_acao, engajamento_raw, origem, produto,
            elegivel, motivo_exclusao, nivel_intencao, intencao_score,
            engajamento_score, recencia_score, score_final, prioridade,
            dados_originais
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            priorizacaoId,
            lead.id_lead || null,
            lead.nome || null,
            lead.telefone || null,
            lead.email || null,
            lead.tags || null,
            lead.data_captura || null,
            lead.data_ultima_acao || null,
            lead.engajamento_raw !== undefined && lead.engajamento_raw !== '' ? lead.engajamento_raw : null,
            lead.origem || null,
            lead.produto || null,
            lead.elegivel || 0,
            lead.motivo_exclusao || null,
            lead.nivel_intencao || null,
            lead.intencao_score || null,
            lead.engajamento_score || null,
            lead.recencia_score || null,
            lead.score_final || null,
            lead.prioridade || null,
            JSON.stringify(lead)
          ],
          (err) => {
            if (err) rej(err);
            else res();
          }
        );
      });
    });

    await Promise.all(inserts);
    savedCount += batch.length;
    if (batchNum % 10 === 0 || batchNum === totalBatches) {
      console.log(`   ✅ [BATCH ${batchNum}/${totalBatches}] ${savedCount}/${leads.length} salvos`);
    }
  }

  console.log(`✅ [PRIORIZACAO SERVICE] Todos os ${leads.length} leads salvos com sucesso!`);
}

/**
 * Atualiza estatísticas da priorização
 */
function atualizarEstatisticas(priorizacaoId, totalElegiveis, totalExcluidos, status) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE priorizacoes
       SET total_clientes_elegiveis = ?,
           total_clientes_excluidos = ?,
           status = ?
       WHERE id = ?`,
      [totalElegiveis, totalExcluidos, status, priorizacaoId],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

/**
 * Atualiza modo de scoring e dados faltantes
 */
function atualizarModoScoring(priorizacaoId, modo, dadosFaltantes) {
  return new Promise((resolve, reject) => {
    db.run(
      `UPDATE priorizacoes SET modo_scoring = ?, dados_faltantes = ? WHERE id = ?`,
      [modo, JSON.stringify(dadosFaltantes), priorizacaoId],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

/**
 * Busca priorização por ID
 */
function buscarPriorizacao(priorizacaoId) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM priorizacoes WHERE id = ?',
      [priorizacaoId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row);
      }
    );
  });
}

/**
 * Busca resultados de uma priorização com filtros
 */
function buscarResultados(priorizacaoId, filtros = {}) {
  return new Promise((resolve, reject) => {
    let sql = 'SELECT * FROM priorizacao_resultados WHERE priorizacao_id = ?';
    const params = [priorizacaoId];

    if (filtros.elegivel !== undefined) {
      sql += ' AND elegivel = ?';
      params.push(filtros.elegivel);
    }

    if (filtros.prioridade) {
      sql += ' AND prioridade = ?';
      params.push(filtros.prioridade);
    }

    const ordenacoesPermitidas = {
      'score_final DESC': 'score_final DESC',
      'score_final ASC': 'score_final ASC',
      'elegivel DESC, score_final DESC': 'elegivel DESC, score_final DESC',
      'nome ASC': 'nome ASC',
      'recencia_score DESC': 'recencia_score DESC',
      'prioridade ASC': 'prioridade ASC'
    };
    const ordenacao = ordenacoesPermitidas[filtros.ordenacao] || 'score_final DESC';
    sql += ` ORDER BY ${ordenacao}`;

    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

/**
 * Gera planilha Excel com resultados priorizados
 */
function gerarPlanilhaPriorizada(resultados) {
  const dadosExportacao = resultados.map(r => {
    const dadosOriginais = JSON.parse(r.dados_originais || '{}');

    return {
      ...dadosOriginais,
      elegivel: r.elegivel === 1 ? 'Sim' : 'Não',
      motivo_exclusao: r.motivo_exclusao || '-',
      nivel_intencao: r.nivel_intencao || '-',
      intencao_score: r.intencao_score !== null ? parseFloat(r.intencao_score).toFixed(4) : '-',
      engajamento_score: r.engajamento_score !== null ? parseFloat(r.engajamento_score).toFixed(4) : '-',
      recencia_score: r.recencia_score !== null ? parseFloat(r.recencia_score).toFixed(4) : '-',
      score_final: r.score_final !== null ? parseFloat(r.score_final).toFixed(4) : '-',
      prioridade: r.prioridade || '-'
    };
  });

  const worksheet = XLSX.utils.json_to_sheet(dadosExportacao);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Priorizacao');

  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Gera CSV para disparo (apenas nome e telefone dos elegíveis, ordenados por score)
 */
function gerarCSVDisparo(resultados) {
  const dadosDisparo = resultados
    .filter(r => r.elegivel === 1)
    .map(r => ({
      nome: r.nome,
      telefone: r.telefone
    }));

  const worksheet = XLSX.utils.json_to_sheet(dadosDisparo);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Disparo');

  return XLSX.write(workbook, { type: 'buffer', bookType: 'csv' });
}

/**
 * Lista todas as priorizações
 */
function listarPriorizacoes(clienteId = null) {
  return new Promise((resolve, reject) => {
    let sql = 'SELECT * FROM priorizacoes';
    const params = [];

    if (clienteId) {
      sql += ' WHERE cliente_id = ?';
      params.push(clienteId);
    }

    sql += ' ORDER BY data_criacao DESC';

    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// ========== MAPEAMENTO DE TAGS ==========

/**
 * Busca mapeamento de tags de um cliente (produtor)
 */
function buscarMapeamentoTags(clienteId) {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT tag_original, nivel_intencao FROM mapeamento_tags WHERE cliente_id = ? ORDER BY tag_original',
      [clienteId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

/**
 * Salva/atualiza mapeamento de tags em lote
 * @param {number} clienteId
 * @param {Array} mapeamentos - [{ tag_original, nivel_intencao }]
 */
async function salvarMapeamentoTags(clienteId, mapeamentos) {
  const usePostgres = require('../database').usePostgres;

  for (const m of mapeamentos) {
    await new Promise((resolve, reject) => {
      if (usePostgres) {
        db.run(
          `INSERT INTO mapeamento_tags (cliente_id, tag_original, nivel_intencao, criado_em, atualizado_em)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT (cliente_id, tag_original) DO UPDATE SET nivel_intencao = EXCLUDED.nivel_intencao, atualizado_em = CURRENT_TIMESTAMP`,
          [clienteId, m.tag_original, m.nivel_intencao],
          (err) => err ? reject(err) : resolve()
        );
      } else {
        db.run(
          `INSERT OR REPLACE INTO mapeamento_tags (cliente_id, tag_original, nivel_intencao, criado_em, atualizado_em)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [clienteId, m.tag_original, m.nivel_intencao],
          (err) => err ? reject(err) : resolve()
        );
      }
    });
  }
}

/**
 * Busca tags não mapeadas de uma priorização
 * Extrai tags únicas dos resultados e compara com mapeamento existente
 */
async function buscarTagsNaoMapeadas(priorizacaoId, clienteId) {
  // Buscar todas as tags dos resultados
  const resultados = await new Promise((resolve, reject) => {
    db.all(
      'SELECT tags FROM priorizacao_resultados WHERE priorizacao_id = ? AND tags IS NOT NULL AND tags != ?',
      [priorizacaoId, ''],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });

  // Extrair tags únicas
  const tagsSet = new Set();
  resultados.forEach(r => {
    if (r.tags) {
      r.tags.split('||').forEach(tag => {
        const t = tag.trim();
        if (t) tagsSet.add(t);
      });
    }
  });

  if (tagsSet.size === 0) return [];

  // Buscar mapeamento existente
  const mapeamentos = await buscarMapeamentoTags(clienteId);
  const tagsMapeadas = new Set(mapeamentos.map(m => m.tag_original));

  // Retornar apenas as não mapeadas
  return Array.from(tagsSet).filter(t => !tagsMapeadas.has(t)).sort();
}

/**
 * Busca opt-outs ativos para um cliente
 * @param {number} clienteId
 * @returns {Promise<Set<string>>} Set de telefones com opt-out
 */
function buscarOptOuts(clienteId) {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT telefone FROM opt_outs WHERE cliente_id = ? AND ativo = 1',
      [clienteId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(new Set((rows || []).map(r => r.telefone)));
      }
    );
  });
}

module.exports = {
  processarArquivo,
  criarPriorizacao,
  salvarResultados,
  atualizarEstatisticas,
  atualizarModoScoring,
  buscarPriorizacao,
  buscarResultados,
  gerarPlanilhaPriorizada,
  gerarCSVDisparo,
  listarPriorizacoes,
  buscarMapeamentoTags,
  salvarMapeamentoTags,
  buscarTagsNaoMapeadas,
  buscarOptOuts
};
