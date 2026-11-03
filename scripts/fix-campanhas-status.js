#!/usr/bin/env node

/**
 * Script para atualizar campanhas em "em_andamento" para "concluida"
 * quando todos os seus jobs foram processados
 */

const db = require('../database');

console.log('🔧 Iniciando correção de status de campanhas...\n');

// Primeiro, listar campanhas que serão atualizadas
console.log('📊 Verificando campanhas com status "em_andamento"...\n');

db.all(
  `SELECT c.id, c.nome, c.status, c.total_mensagens, c.enviados, c.erros,
          COUNT(j.id) as total_jobs,
          COUNT(CASE WHEN j.status = 'pending' THEN 1 END) as jobs_pendentes,
          COUNT(CASE WHEN j.status = 'processing' THEN 1 END) as jobs_processando,
          COUNT(CASE WHEN j.status = 'completed' THEN 1 END) as jobs_concluidos,
          COUNT(CASE WHEN j.status = 'failed' THEN 1 END) as jobs_falhos
   FROM campanhas c
   LEFT JOIN jobs j ON c.id = j.campanha_id
   WHERE c.status = 'em_andamento'
   GROUP BY c.id
   ORDER BY c.id DESC`,
  [],
  (err, campanhas) => {
    if (err) {
      console.error('❌ Erro ao buscar campanhas:', err);
      process.exit(1);
    }

    if (!campanhas || campanhas.length === 0) {
      console.log('✅ Nenhuma campanha com status "em_andamento" encontrada.\n');
      process.exit(0);
    }

    console.log(`📋 Encontradas ${campanhas.length} campanhas em "em_andamento":\n`);

    const campanhsParaAtualizar = [];

    campanhas.forEach(c => {
      const pendentes = c.jobs_pendentes + c.jobs_processando;
      const processados = c.jobs_concluidos + c.jobs_falhos;
      const podeAtualizar = pendentes === 0 && c.total_jobs > 0;

      console.log(`Campanha #${c.id}: ${c.nome}`);
      console.log(`  Total de jobs: ${c.total_jobs}`);
      console.log(`  Pendentes/Processando: ${pendentes}`);
      console.log(`  Concluídos: ${c.jobs_concluidos}`);
      console.log(`  Falhos: ${c.jobs_falhos}`);
      console.log(`  Pode atualizar: ${podeAtualizar ? '✅ SIM' : '❌ NÃO (ainda tem jobs pendentes)'}\n`);

      if (podeAtualizar) {
        campanhsParaAtualizar.push(c.id);
      }
    });

    if (campanhsParaAtualizar.length === 0) {
      console.log('⚠️  Nenhuma campanha pode ser atualizada (todas ainda têm jobs pendentes).\n');
      process.exit(0);
    }

    console.log(`\n🔄 Atualizando ${campanhsParaAtualizar.length} campanhas...\n`);

    // Atualizar campanhas
    const placeholders = campanhsParaAtualizar.map(() => '?').join(',');

    db.run(
      `UPDATE campanhas
       SET status = 'concluida'
       WHERE id IN (${placeholders})`,
      campanhsParaAtualizar,
      function(err) {
        if (err) {
          console.error('❌ Erro ao atualizar campanhas:', err);
          process.exit(1);
        }

        console.log(`✅ ${this.changes || campanhsParaAtualizar.length} campanhas atualizadas com sucesso!\n`);
        console.log('Campanhas atualizadas:');
        campanhsParaAtualizar.forEach(id => {
          const campanha = campanhas.find(c => c.id === id);
          console.log(`  - #${id}: ${campanha.nome}`);
        });

        console.log('\n🎉 Processo concluído!\n');
        process.exit(0);
      }
    );
  }
);
