# Disparador Drive

Painel web multi-cliente para disparo pelo WhatsApp Cloud API. Cada cliente tem login próprio e só vê os próprios dados; o administrador cadastra clientes e usuários. Dados no Postgres; o app não grava nada em disco. Requer Node.js 24+.

## Como rodar

```bash
npm install
DATABASE_URL=postgres://... npm run migrate
DATABASE_URL=postgres://... ADMIN_EMAIL=admin@exemplo.com ADMIN_PASSWORD=troque-isto npm start
```

Abra `http://127.0.0.1:3030`. Clientes entram em `/login` e vão para `/app`. O admin entra em `/admin/login` com `ADMIN_EMAIL`/`ADMIN_PASSWORD` e vai para `/admin` (sessões e cookies separados). `/health` e `/webhook` são públicos.

## Variáveis de ambiente

| Variável | Uso |
|---|---|
| `DATABASE_URL` | Conexão com o Postgres. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Login do administrador. Sem elas, não há login admin. |
| `NODE_ENV` | Use `production` em produção (cookie `Secure` e exige Origin `https://`). |
| `META_APP_SECRET` | Valida a assinatura do `POST /webhook`. |
| `VERIFY_TOKEN` | Verificação do webhook na Meta (`GET /webhook`). |
| `PORT` | Porta HTTP. Padrão: `3030`. |
| `META_API_VERSION` | Versão da Graph API. Padrão: `v25.0`. |
| `WHATSAPP_TOKEN` | Token permanente de usuário do sistema do Business Manager, com acesso às contas WhatsApp dos clientes. É o único token usado nas chamadas à Meta (não fica no banco nem no painel). Sem ela o app sobe, mas testar conexão, listar modelos e enviar de verdade respondem "Token da Meta não configurado no servidor." e campanhas reais em andamento são pausadas. |
| `META_GRAPH_URL` | Opcional. Substitui a URL base da Graph API (usado nos testes). |
| `WORKER_TICK_MS` | Opcional. Intervalo da fila de envio em ms. Padrão: `700` (uma mensagem por vez). |
| `META_TIMEOUT_MS` | Opcional. Timeout das chamadas de envio/upload à Meta em ms. Padrão: `15000`. Sem resposta, a mensagem vira "Verificar na Meta" e não é reenviada. |

## Testes

Os testes de integração precisam de um Postgres descartável com as migrations aplicadas (as tabelas são apagadas no início). Sem `TEST_DATABASE_URL`, eles são pulados.

```bash
DATABASE_URL=$TEST_DATABASE_URL npm run migrate
TEST_DATABASE_URL=postgres://... npm test
```
