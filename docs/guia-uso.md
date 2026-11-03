# 📖 Guia de Uso - Passo a Passo

Como fazer seu primeiro disparo em massa via WhatsApp.

---

## 🎯 Fluxo Completo
```
1. Preparar CSV com dados dos clientes
2. Upload do CSV na plataforma
3. Configurar template e campanha
4. Disparar mensagens
5. Acompanhar resultados
```

---

## 📋 PASSO 1: Preparar o CSV

Crie um arquivo CSV com estas colunas (separadas por `;`):
```csv
nome;telefone;ultimacompra;contatoloja
João Silva;11999999999;Tênis Nike;11988887777
Maria Santos;11988888888;Bolsa Couro;11977776666
Pedro Costa;11977777777;Camisa Polo;11966665555
```

**Campos obrigatórios:**
- `nome` - Nome do cliente
- `telefone` - Telefone com DDD (11 dígitos)
- `ultimacompra` - Produto da última compra
- `contatoloja` - Telefone de contato da loja

**Salve como:** `base_clientes.csv`

---

## 🔼 PASSO 2: Upload do CSV

**Endpoint:** `POST /upload`

**Postman:**
- Método: `POST`
- URL: `https://sua-url.railway.app/upload`
- Body: `form-data`
  - Key: `file`
  - Type: `File`
  - Value: Selecione seu CSV

**Resposta:**
```json
{
  "headers": ["nome", "telefone", "ultimacompra", "contatoloja"],
  "totalLinhas": 3,
  "amostra": [...]
}
```

✅ Anote os dados da amostra

---

## 📝 PASSO 3: Montar JSON de disparo

Use os dados da amostra para montar:
```json
{
  "nomeCliente": "Franquia Nike Centro",
  "nomeCampanha": "Reativação Dezembro 2025",
  "nomeTemplate": "reativacao_cliente",
  "idiomaTemplate": "pt_BR",
  "modoTeste": false,
  "mensagens": [
    {
      "id": 1,
      "dados": {
        "nome": "João Silva",
        "telefone": "11999999999",
        "ultimacompra": "Tênis Nike",
        "contatoloja": "11988887777"
      }
    },
    {
      "id": 2,
      "dados": {
        "nome": "Maria Santos",
        "telefone": "11988888888",
        "ultimacompra": "Bolsa Couro",
        "contatoloja": "11977776666"
      }
    }
  ]
}
```

---

## 🚀 PASSO 4: Disparar

**Endpoint:** `POST /disparar`

**Postman:**
- Método: `POST`
- URL: `https://sua-url.railway.app/disparar`
- Headers:
  - `Content-Type: application/json`
- Body: `raw` → `JSON`
  - Cole o JSON montado acima

**Clique em SEND**

**Aguarde:** O sistema processa uma mensagem por segundo

---

## 📊 PASSO 5: Ver Resultados

**Resposta:**
```json
{
  "campanhaId": 1,
  "metodo": "WhatsApp Real (Meta Cloud API)",
  "resumo": {
    "total": 2,
    "enviados": 2,
    "erros": 0,
    "tempoTotal": "2.51s"
  }
}
```

**Consultar campanha:**
```
GET /campanhas/1
```

---

## 📱 PASSO 6: Verificar no WhatsApp

Os clientes recebem:
```
🎉 Novidades para você!

Olá João Silva! 👋

Sentimos sua falta! Vi que sua última compra foi Tênis Nike.

[resto do template...]
```

---

## 🔄 Próximos Passos

- [Como criar templates na Meta →](templates.md)
- [Referência completa da API →](api-reference.md)
- [Resolver problemas comuns →](troubleshooting.md)