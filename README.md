# Disparador Drive

Painel web para importar contatos (CSV), montar campanhas com modelos aprovados na Meta e disparar pelo WhatsApp Cloud API, com modo simulação, opt-out ("SAIR") e webhook assinado para status de entrega. Requer Node.js 24+.

## Como rodar

```bash
npm install
ADMIN_USERNAME=admin ADMIN_PASSWORD=troque-isto npm start
```

Abra `http://127.0.0.1:3030` e entre com o login definido. `/health` e `/webhook` são públicos.

## Variáveis de ambiente

| Variável | Uso |
|---|---|
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Login do painel (Basic Auth). Sem elas, o painel responde 503. |
| `META_APP_SECRET` | Valida a assinatura do `POST /webhook`. |
| `VERIFY_TOKEN` | Verificação do webhook na Meta (`GET /webhook`). |
| `LOCAL_DATA_DIR` | Pasta do banco e da conexão. Padrão: `/data`. |
| `PORT` | Porta HTTP. Padrão: `3030`. |
| `META_API_VERSION` | Versão da Graph API. Padrão: `v25.0`. |

## Testes

```bash
npm test
```
