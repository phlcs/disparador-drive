# MVP Disparador WhatsApp

Sistema profissional de disparo em massa via WhatsApp Business Cloud API para reativação de clientes no varejo.

---

## 🎯 Para quem é este sistema?

- Franquias de varejo com pouca autonomia de marketing
- Lojas que querem reativar clientes nativos (inativos)
- Negócios que precisam disparos personalizados em massa

---

## ✨ Funcionalidades

✅ **Disparos em massa** via WhatsApp oficial  
✅ **Templates personalizados** com variáveis  
✅ **Upload de CSV** com detecção automática  
✅ **Controle de status** individual por mensagem  
✅ **Histórico completo** de campanhas  
✅ **Webhook** para capturar respostas  
✅ **Tréplica automática** com controle de 24h  
✅ **Relatórios** e estatísticas detalhadas  

---

## 🚀 Começar

- [📖 Guia de Início Rápido](guia-inicio.md)
- [🎯 Guia de Uso Completo](guia-uso.md)
- [📡 Referência da API](api-reference.md)
- [📝 Templates WhatsApp](templates.md)
- [🔧 Troubleshooting](troubleshooting.md)

---

## 🏗️ Arquitetura

**Stack:**
- Node.js + Express
- SQLite (migração para PostgreSQL planejada)
- WhatsApp Business Cloud API (Meta)
- Deploy: Railway

**Fluxo:**
```
Upload CSV → Gerar mensagens → Disparar via template → 
Cliente responde → Webhook captura → Tréplica automática
```

---

## 📊 Endpoints Principais

| Endpoint | Método | Descrição |
|----------|--------|-----------|
| `/upload` | POST | Upload de CSV |
| `/gerar-mensagens` | POST | Gerar mensagens com template |
| `/disparar` | POST | Disparar campanha |
| `/campanhas` | GET | Listar todas as campanhas |
| `/campanhas/:id` | GET | Detalhes de uma campanha |
| `/webhook` | POST | Receber respostas |

[Ver documentação completa da API →](api-reference.md)

---

## 💰 Modelo de Negócio

**Proposta de valor:**
- Análise prévia de base de clientes nativos
- Disparos personalizados via WhatsApp oficial
- Cobrança: custo fixo + fee sobre conversões

**Diferencial:**
- Foco em franqueados (nicho específico)
- Cobrança por resultado (não mensalidade)
- Expertise em varejo

---

## 📞 Suporte

Para dúvidas ou suporte:
- GitHub Issues: [link]
- Email: [seu email]

---

**Desenvolvido por:** Pedro Castro  
**Versão:** 1.0.0  
**Última atualização:** Dezembro 2025