# Disparador local

Abra http://127.0.0.1:3030 enquanto o servidor estiver ligado.

Para iniciar novamente: dê dois cliques em `iniciar-local.command`, ou use Node.js 24+ com `node local/server.js`. As dependências do projeto precisam estar instaladas (`pnpm install` ou `npm install`). O painel local não depende da compilação do pacote sqlite3 antigo: usa o SQLite nativo do Node 24.

## Primeiro uso
1. Em **Contatos**, baixe o exemplo, edite e importe o CSV (nome,telefone; vírgula ou ponto e vírgula). O exemplo contém o celular fornecido pelo proprietário para teste.
2. Em **Nova campanha**, deixe **Simulação**, escolha contatos, modelo e idioma. Revise e confirme. A simulação nunca chama a Meta.
3. Consulte os resultados e exporte o CSV. É possível pausar a fila, retomar ou cancelar mensagens pendentes.
4. Para envio real, configure um token válido em **Conexão Meta**. Os IDs do app e número de teste estão preenchidos. Use destinatários verificados na Meta. O token do teste anterior não foi copiado para este projeto.
5. Escolha **Envio real**, revise a lista e confirme explicitamente. A fila envia uma mensagem por vez, sem repetição automática de erros ou timeouts.

## Escopo e dados
- Interface e API locais em `local/`, aproveitando a integração `whatsapp.js` da base original. Os arquivos e o fluxo antigos permanecem disponíveis com `npm start` (dependências legadas necessárias).
- Banco persistente em `local/data/workspace.db`; credencial em `local/data/connection.json` com permissão de leitura/escrita só do proprietário. Arquivos ignorados pelo Git. Não compartilhar a pasta data.
- Acesso restrito a loopback (127.0.0.1), proteção de origem e token contra requisições de outros sites. Sem login de múltiplos usuários: esta é uma ferramenta local para um operador.
- Templates de corpo de texto com parâmetros posicionais ou nomeados. Header de mídia e botões não fazem parte desta interface inicial. Nome/idioma devem corresponder a modelos aprovados na Meta.
- Importação de até 1.000 linhas por arquivo. Duplicados são ignorados; descadastros são preservados e checados novamente antes de cada envio.
- “Aceita pela Meta” não significa entregue. Webhook público, login dos clientes, Embedded Signup e cobrança de mensalidade ainda precisam ser implementados para SaaS.
- Campanhas em execução ficam pausadas após reiniciar. Envios interrompidos ficam como “Verificar na Meta”; não são repetidos automaticamente.
- O computador e o processo precisam permanecer ligados para processar a fila. Pausar/cancelar não interrompe uma requisição já enviada à Meta.

## Verificação
`node --test local/test/*.test.js`

A integração de teste usa banco temporário e somente simulações. Não envia mensagens reais.

## Origem
Base local identificada pelo README como `pedrohlcastros/mvp-disparador`. O conector GitHub retornou 404 para esse repositório nesta sessão; esta implementação não foi sincronizada nem publicada no GitHub.
