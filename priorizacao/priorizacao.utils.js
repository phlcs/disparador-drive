/**
 * Funções utilitárias para o Modelo de Priorização de Leads (Infoprodutos)
 *
 * Score = (0.40 × intenção) + (0.30 × engajamento) + (0.30 × recência)
 */

// Mapa de scores por nível de intenção
const INTENCAO_SCORES = {
  checkout: 1.0,
  boleto: 0.8,
  pagina_vendas: 0.4,
  captura: 0.1
};

/**
 * Converte data no formato DD/MM/YYYY, serial do Excel ou Date para objeto Date
 * @param {string|number|Date} dataInput - Data em diversos formatos
 * @returns {Date|null} Objeto Date ou null se inválido
 */
function parseDataBR(dataInput) {
  if (!dataInput) return null;

  if (dataInput instanceof Date) {
    return isNaN(dataInput.getTime()) ? null : dataInput;
  }

  if (typeof dataInput === 'number') {
    const excelEpoch = new Date(1899, 11, 30);
    const data = new Date(excelEpoch.getTime() + dataInput * 86400000);
    return isNaN(data.getTime()) ? null : data;
  }

  if (typeof dataInput === 'string') {
    const dataStr = dataInput.trim();

    if (dataStr.includes('/')) {
      const partes = dataStr.split('/');
      if (partes.length === 3) {
        const dia = parseInt(partes[0], 10);
        const mes = parseInt(partes[1], 10) - 1;
        const ano = parseInt(partes[2], 10);
        if (!isNaN(dia) && !isNaN(mes) && !isNaN(ano)) {
          return new Date(ano, mes, dia);
        }
      }
    }

    if (dataStr.includes('-')) {
      const data = new Date(dataStr);
      return isNaN(data.getTime()) ? null : data;
    }

    const numero = parseFloat(dataStr);
    if (!isNaN(numero) && numero > 0) {
      const excelEpoch = new Date(1899, 11, 30);
      const data = new Date(excelEpoch.getTime() + numero * 86400000);
      return isNaN(data.getTime()) ? null : data;
    }
  }

  return null;
}

/**
 * Calcula diferença em dias entre duas datas
 * @param {Date} dataInicio
 * @param {Date} dataFim
 * @returns {number}
 */
function calcularDiasDiferenca(dataInicio, dataFim) {
  const diffMs = dataFim.getTime() - dataInicio.getTime();
  return Math.floor(diffMs / 86400000);
}

/**
 * Calcula dias de recência a partir das datas do lead
 * Usa a data mais recente entre data_captura e data_ultima_acao
 * @param {string} dataCapturaStr
 * @param {string} dataUltimaAcaoStr
 * @returns {number|null} Dias desde a atividade mais recente, ou null se sem datas
 */
function calcularDiasRecencia(dataCapturaStr, dataUltimaAcaoStr) {
  const dataCaptura = parseDataBR(dataCapturaStr);
  const dataUltimaAcao = parseDataBR(dataUltimaAcaoStr);

  let dataMaisRecente = null;

  if (dataCaptura && dataUltimaAcao) {
    dataMaisRecente = dataCaptura > dataUltimaAcao ? dataCaptura : dataUltimaAcao;
  } else if (dataCaptura) {
    dataMaisRecente = dataCaptura;
  } else if (dataUltimaAcao) {
    dataMaisRecente = dataUltimaAcao;
  }

  if (!dataMaisRecente) return null;

  return calcularDiasDiferenca(dataMaisRecente, new Date());
}

/**
 * Calcula score de recência baseado em dias
 * 0-30d → 1.0, 31-90d → 0.7, 91-180d → 0.4, 181-365d → 0.2, >365d → 0.0
 * @param {number|null} dias
 * @returns {number}
 */
function calcularRecenciaScore(dias) {
  if (dias === null || dias === undefined) return 0.2; // fallback conservador

  if (dias <= 30) return 1.0;
  if (dias <= 90) return 0.7;
  if (dias <= 180) return 0.4;
  if (dias <= 365) return 0.2;
  return 0.0;
}

/**
 * Calcula score de engajamento baseado no valor raw (0-100)
 * 70-100 → 1.0, 40-69 → 0.6, 10-39 → 0.3, 0-9 → 0.0
 * @param {number|null|undefined} engajamentoRaw
 * @returns {number}
 */
function calcularEngajamentoScore(engajamentoRaw) {
  if (engajamentoRaw === null || engajamentoRaw === undefined || engajamentoRaw === '') {
    return 0.3; // fallback neutro
  }

  const valor = parseInt(engajamentoRaw, 10);
  if (isNaN(valor)) return 0.3;

  if (valor >= 70) return 1.0;
  if (valor >= 40) return 0.6;
  if (valor >= 10) return 0.3;
  return 0.0;
}

/**
 * Calcula score de intenção baseado nas tags do lead e no mapeamento do produtor
 * Usa a tag de maior score quando há múltiplas
 * @param {string} tagsStr - Tags separadas por ||
 * @param {Object} mapeamentoMap - Map de tag_original → nivel_intencao
 * @returns {{ score: number, nivel: string }}
 */
function calcularIntencaoScore(tagsStr, mapeamentoMap) {
  if (!tagsStr || !tagsStr.trim()) {
    return { score: INTENCAO_SCORES.captura, nivel: 'captura' };
  }

  const tags = tagsStr.split('||').map(t => t.trim()).filter(t => t);

  if (tags.length === 0) {
    return { score: INTENCAO_SCORES.captura, nivel: 'captura' };
  }

  let melhorScore = 0;
  let melhorNivel = 'captura';

  for (const tag of tags) {
    const nivel = (mapeamentoMap && mapeamentoMap[tag]) || 'captura';
    const score = INTENCAO_SCORES[nivel] || INTENCAO_SCORES.captura;
    if (score > melhorScore) {
      melhorScore = score;
      melhorNivel = nivel;
    }
  }

  return { score: melhorScore, nivel: melhorNivel };
}

/**
 * Detecta o modo de scoring baseado nos dados disponíveis no batch de leads
 * @param {Array} leads - Array de leads (dados parseados)
 * @param {boolean} temMapeamentoIntencao - Se o produtor tem mapeamento de tags
 * @returns {{ modo: string, dadosFaltantes: string[] }}
 */
function detectarModoScoring(leads, temMapeamentoIntencao) {
  if (!leads || leads.length === 0) {
    return { modo: 'sem_scoring', dadosFaltantes: ['todos'] };
  }

  const dadosFaltantes = [];

  // Verificar se há dados de intenção (tags preenchidas + mapeamento existe)
  const temTags = leads.some(l => l.tags && l.tags.trim());
  if (!temTags || !temMapeamentoIntencao) {
    dadosFaltantes.push('intencao');
  }

  // Verificar se há dados de engajamento
  const temEngajamento = leads.some(l =>
    l.engajamento_raw !== null && l.engajamento_raw !== undefined && l.engajamento_raw !== ''
  );
  if (!temEngajamento) {
    dadosFaltantes.push('engajamento');
  }

  // Verificar se há dados de recência (pelo menos data_captura)
  const temRecencia = leads.some(l =>
    (l.data_captura && l.data_captura.toString().trim()) ||
    (l.data_ultima_acao && l.data_ultima_acao.toString().trim())
  );
  if (!temRecencia) {
    dadosFaltantes.push('recencia');
  }

  // Determinar modo
  if (dadosFaltantes.length === 0) {
    return { modo: 'completo', dadosFaltantes: [] };
  }

  // Degradação extrema: sem nenhum dado além de nome+telefone
  if (dadosFaltantes.length >= 3 || (dadosFaltantes.includes('intencao') && dadosFaltantes.includes('engajamento') && dadosFaltantes.includes('recencia'))) {
    return { modo: 'sem_scoring', dadosFaltantes };
  }

  if (dadosFaltantes.includes('intencao') && !dadosFaltantes.includes('engajamento')) {
    return { modo: 'sem_intencao', dadosFaltantes };
  }

  if (dadosFaltantes.includes('engajamento') && !dadosFaltantes.includes('intencao')) {
    return { modo: 'sem_engajamento', dadosFaltantes };
  }

  // Qualquer outra combinação parcial: usar modo completo com fallbacks individuais
  return { modo: 'completo', dadosFaltantes };
}

/**
 * Calcula score final com pesos ajustados pelo modo de scoring
 * @param {number} intencaoScore
 * @param {number} engajamentoScore
 * @param {number} recenciaScore
 * @param {string} modo - 'completo', 'sem_intencao', 'sem_engajamento', 'sem_scoring'
 * @returns {number|null} Score entre 0-1 ou null se sem_scoring
 */
function calcularScoreFinal(intencaoScore, engajamentoScore, recenciaScore, modo) {
  let score;

  switch (modo) {
    case 'completo':
      score = (0.40 * intencaoScore) + (0.30 * engajamentoScore) + (0.30 * recenciaScore);
      break;
    case 'sem_intencao':
      score = (0.50 * engajamentoScore) + (0.50 * recenciaScore);
      break;
    case 'sem_engajamento':
      score = (0.55 * intencaoScore) + (0.15 * 0.3) + (0.30 * recenciaScore);
      break;
    case 'sem_scoring':
      return null;
    default:
      score = (0.40 * intencaoScore) + (0.30 * engajamentoScore) + (0.30 * recenciaScore);
  }

  return parseFloat(score.toFixed(4));
}

/**
 * Classifica prioridade baseado no score final
 * Alta ≥ 0.70, Média ≥ 0.40, Baixa < 0.40
 * @param {number|null} scoreFinal
 * @returns {string|null}
 */
function classificarPrioridade(scoreFinal) {
  if (scoreFinal === null || scoreFinal === undefined) return null;
  if (scoreFinal >= 0.70) return 'alta';
  if (scoreFinal >= 0.40) return 'media';
  return 'baixa';
}

/**
 * Verifica elegibilidade de um lead para disparo
 * @param {Object} lead - Dados do lead
 * @param {Set} optOutSet - Set de telefones com opt-out ativo
 * @returns {{ elegivel: boolean, motivo: string|null }}
 */
function verificarElegibilidadeLead(lead, optOutSet) {
  // 1. Telefone válido
  if (!lead.telefone || !lead.telefone.toString().trim()) {
    return { elegivel: false, motivo: 'sem_telefone' };
  }

  const telefone = lead.telefone.toString().trim();

  // 2. Opt-out
  if (optOutSet && optOutSet.has(telefone)) {
    return { elegivel: false, motivo: 'opt_out' };
  }

  // 3. Lead muito frio (>12 meses sem ação E sem engajamento)
  const dias = calcularDiasRecencia(lead.data_captura, lead.data_ultima_acao);
  const engRaw = lead.engajamento_raw !== null && lead.engajamento_raw !== undefined && lead.engajamento_raw !== ''
    ? parseInt(lead.engajamento_raw, 10) : null;

  if (dias !== null && dias > 365 && (engRaw === null || engRaw === 0)) {
    return { elegivel: false, motivo: 'lead_frio' };
  }

  return { elegivel: true, motivo: null };
}

/**
 * Dedup por telefone — mantém o lead com maior potencial de score
 * @param {Array} leads - Array de leads com dados parseados
 * @returns {{ unicos: Array, duplicados: Array }} - Leads únicos e os IDs dos duplicados
 */
function dedupPorTelefone(leads) {
  const porTelefone = {};

  for (const lead of leads) {
    const tel = (lead.telefone || '').toString().trim();
    if (!tel) continue;

    if (!porTelefone[tel]) {
      porTelefone[tel] = [];
    }
    porTelefone[tel].push(lead);
  }

  const unicos = [];
  const duplicados = [];

  for (const tel of Object.keys(porTelefone)) {
    const grupo = porTelefone[tel];
    if (grupo.length === 1) {
      unicos.push(grupo[0]);
      continue;
    }

    // Ordenar por potencial: mais tags > maior engajamento > data mais recente
    grupo.sort((a, b) => {
      // Mais tags = maior potencial
      const tagsA = (a.tags || '').split('||').filter(t => t.trim()).length;
      const tagsB = (b.tags || '').split('||').filter(t => t.trim()).length;
      if (tagsB !== tagsA) return tagsB - tagsA;

      // Maior engajamento
      const engA = parseInt(a.engajamento_raw) || 0;
      const engB = parseInt(b.engajamento_raw) || 0;
      if (engB !== engA) return engB - engA;

      // Data mais recente (menor dias de recência)
      const diasA = calcularDiasRecencia(a.data_captura, a.data_ultima_acao) || 9999;
      const diasB = calcularDiasRecencia(b.data_captura, b.data_ultima_acao) || 9999;
      return diasA - diasB;
    });

    unicos.push(grupo[0]);
    for (let i = 1; i < grupo.length; i++) {
      duplicados.push(grupo[i]);
    }
  }

  return { unicos, duplicados };
}

module.exports = {
  parseDataBR,
  calcularDiasDiferenca,
  calcularDiasRecencia,
  calcularRecenciaScore,
  calcularEngajamentoScore,
  calcularIntencaoScore,
  calcularScoreFinal,
  classificarPrioridade,
  verificarElegibilidadeLead,
  dedupPorTelefone,
  detectarModoScoring,
  INTENCAO_SCORES
};
