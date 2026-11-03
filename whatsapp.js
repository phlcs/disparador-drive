const axios = require('axios');

const WHATSAPP_API_URL = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`;

// Formatar número de telefone para padrão internacional
function formatarTelefone(telefone) {
  let numero = telefone.replace(/\D/g, '');
  
  if (!numero.startsWith('55')) {
    numero = '55' + numero;
  }
  
  return numero;
}

// Mapear códigos de erro da Meta
function mapearErro(error) {
  const errorData = error.response?.data?.error;
  
  if (!errorData) {
    return {
      codigo: 'ERRO_DESCONHECIDO',
      mensagem: error.message,
      detalhes: 'Erro não identificado'
    };
  }
  
  const codigoErro = errorData.code;
  const subcodigo = errorData.error_subcode;
  
  const errosConhecidos = {
    131031: 'Número não está no WhatsApp',
    131026: 'Número bloqueou mensagens comerciais',
    131047: 'Atingiu limite de mensagens por segundo',
    131051: 'Template não encontrado ou não aprovado',
    131056: 'Número de destino inválido',
    190: 'Token de acesso inválido ou expirado',
    368: 'Conta temporariamente bloqueada por spam'
  };
  
  return {
    codigo: codigoErro,
    subcodigo: subcodigo,
    mensagem: errosConhecidos[codigoErro] || errorData.message,
    detalhes: errorData.error_user_msg || 'Sem detalhes adicionais'
  };
}

// Enviar mensagem usando TEMPLATE com credenciais customizadas
async function enviarTemplate(telefone, nomeTemplate, idioma, parametros, credenciais, variaveisTemplate, botoesTemplate, options = {}) {
  try {
    const telefoneFormatado = formatarTelefone(telefone);
    
    // Usar credenciais passadas ou variáveis de ambiente (fallback)
    const token = credenciais?.token || process.env.WHATSAPP_TOKEN;
    const phoneId = credenciais?.phoneId || process.env.WHATSAPP_PHONE_ID;
    
    console.log(`📤 Enviando template "${nomeTemplate}" para ${telefoneFormatado}`);
    console.log(`   Phone ID: ${phoneId}`);
    console.log(`   Variáveis do template:`, variaveisTemplate);
    
    // Se variaveisTemplate foi fornecido, usar apenas essas variáveis
    // Caso contrário, usar todas exceto telefone
    let parametrosTemplate = [];
    
    if (variaveisTemplate && Array.isArray(variaveisTemplate)) {
      // Modo explícito: pega apenas as variáveis declaradas
      parametrosTemplate = variaveisTemplate
        .map(nomeVariavel => {
          const valor = parametros[nomeVariavel];
          if (valor === undefined) {
            console.warn(`⚠️ Variável {{${nomeVariavel}}} não encontrada nos dados!`);
            return null;
          }
          console.log(`   {{${nomeVariavel}}}: ${valor}`);
          return {
            type: 'text',
            ...(options.named === false ? {} : { parameter_name: nomeVariavel }),
            text: String(valor)
          };
        })
        .filter(p => p !== null); // Remove variáveis não encontradas
    } else {
      // Modo automático (fallback): remove apenas telefone
      parametrosTemplate = Object.entries(parametros)
        .filter(([key]) => key.toLowerCase() !== 'telefone')
        .map(([key, valor]) => {
          console.log(`   {{${key}}}: ${valor}`);
          return {
            type: 'text',
            parameter_name: key,
            text: String(valor)
          };
        });
    }
    
    // Montar components
      const components = [];

      // HEADER: Adicionar mídia se existir
      if (parametros.url_imagem || parametros.url_documento) {
        const headerParams = [];
        
        if (parametros.url_imagem) {
          console.log(`   🖼️ Imagem: ${parametros.url_imagem}`);
          headerParams.push({
            type: 'image',
            image: {
              link: parametros.url_imagem
            }
          });
        }
        
        if (parametros.url_documento) {
          console.log(`   📄 Documento: ${parametros.url_documento}`);
          headerParams.push({
            type: 'document',
            document: {
              link: parametros.url_documento,
              filename: parametros.nome_arquivo || 'documento.pdf'
            }
          });
        }
        
        if (headerParams.length > 0) {
          components.push({
            type: 'header',
            parameters: headerParams
          });
        }
      }

      // BODY: Adicionar parâmetros de texto
      if (parametrosTemplate.length > 0) {
        components.push({
          type: 'body',
          parameters: parametrosTemplate
        });
      }

      // BOTÕES: Adicionar botões dinâmicos se configurados
      if (botoesTemplate && Array.isArray(botoesTemplate) && botoesTemplate.length > 0) {
        for (const botao of botoesTemplate) {
          const valor = parametros[botao.coluna];
          if (valor === undefined || valor === '') {
            console.warn(`⚠️ Coluna "${botao.coluna}" não encontrada para botão index ${botao.index}`);
            continue;
          }

          let paramObj;
          switch (botao.sub_type) {
            case 'url':
              paramObj = { type: 'text', text: String(valor) };
              break;
            case 'quick_reply':
              paramObj = { type: 'payload', payload: String(valor) };
              break;
            case 'copy_code':
              paramObj = { type: 'coupon_code', coupon_code: String(valor) };
              break;
            default:
              console.warn(`⚠️ sub_type desconhecido: ${botao.sub_type}`);
              continue;
          }

          console.log(`   🔘 Botão [${botao.sub_type}] index ${botao.index}: ${valor}`);
          components.push({
            type: 'button',
            sub_type: botao.sub_type,
            index: botao.index,
            parameters: [paramObj]
          });
        }
      }

      const payload = {
        messaging_product: 'whatsapp',
        to: telefoneFormatado,
        type: 'template',
        template: {
          name: nomeTemplate,
          language: {
            code: idioma || 'pt_BR'
          }
        }
      };

      if (components.length > 0) {
        payload.template.components = components;
      }
    
    console.log('🔍 Payload enviado para Meta:', JSON.stringify(payload, null, 2));
    
    const response = await axios.post(
      `${WHATSAPP_API_URL}/${phoneId}/messages`,
      payload,
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    console.log(`✅ Template enviado para ${telefoneFormatado}`);
    
    return {
      sucesso: true,
      messageId: response.data.messages[0].id,
      telefone: telefoneFormatado,
      template: nomeTemplate
    };
    
  } catch (error) {
    const erroMapeado = mapearErro(error);
    
    console.error(`❌ Erro ao enviar template para ${telefone}:`);
    console.error(`   Código: ${erroMapeado.codigo}`);
    console.error(`   Mensagem: ${erroMapeado.mensagem}`);
    
    return {
      sucesso: false,
      erro: erroMapeado.mensagem,
      codigoErro: erroMapeado.codigo,
      detalhes: erroMapeado.detalhes
    };
  }
}

// Enviar mensagem de texto simples (para tréplicas dentro de 24h)
async function enviarTexto(telefone, mensagem, credenciais) {
  try {
    const telefoneFormatado = formatarTelefone(telefone);
    
    // Usar credenciais passadas ou variáveis de ambiente (fallback)
    const token = credenciais?.token || process.env.WHATSAPP_TOKEN;
    const phoneId = credenciais?.phoneId || process.env.WHATSAPP_PHONE_ID;
    
    console.log(`📤 Enviando texto para ${telefoneFormatado}`);
    
    const response = await axios.post(
      `${WHATSAPP_API_URL}/${phoneId}/messages`,
      {
        messaging_product: 'whatsapp',
        to: telefoneFormatado,
        type: 'text',
        text: {
          body: mensagem
        }
      },
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    console.log(`✅ Texto enviado para ${telefoneFormatado}`);
    
    return {
      sucesso: true,
      messageId: response.data.messages[0].id,
      telefone: telefoneFormatado
    };
    
  } catch (error) {
    const erroMapeado = mapearErro(error);
    
    console.error(`❌ Erro ao enviar texto para ${telefone}:`);
    console.error(`   Código: ${erroMapeado.codigo}`);
    console.error(`   Mensagem: ${erroMapeado.mensagem}`);
    
    return {
      sucesso: false,
      erro: erroMapeado.mensagem,
      codigoErro: erroMapeado.codigo,
      detalhes: erroMapeado.detalhes
    };
  }
}

module.exports = {
  enviarTemplate,
  enviarTexto,
  formatarTelefone
};