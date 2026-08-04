"use strict";

const OpenAI = require("openai");
function normalizarResumo(valor) {
  return String(valor || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function ehResumoTecnicoFluxoIA(mensagem) {
  const texto = normalizarResumo(mensagem);
  return texto.startsWith("confira os dados:")
    && texto.includes("esta tudo certo?")
    && texto.includes("responda sim para confirmar");
}

function camposDoResumo(mensagem) {
  const campos = {};
  for (const linha of String(mensagem || "").split(/\r?\n/)) {
    const match = linha.trim().match(/^-\s*([^:]+):\s*(.+)$/);
    if (!match) continue;
    campos[normalizarResumo(match[1])] = String(match[2] || "").trim();
  }
  return campos;
}

function campoResumo(campos, ...nomes) {
  for (const nome of nomes) {
    const valor = campos[normalizarResumo(nome)];
    if (valor) return valor;
  }
  return "";
}

function formatarValorResumo(valor) {
  const texto = String(valor || "").trim();
  if (!texto) return "";
  const normalizado = texto.includes(",") ? texto.replace(/\./g, "").replace(",", ".") : texto;
  const numero = Number(normalizado.replace(/[^0-9.-]/g, ""));
  if (!Number.isFinite(numero)) return texto;
  return numero.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatarValorPositivoResumo(valor) {
  const texto = String(valor || "").trim();
  if (!texto) return "";
  const normalizado = texto.includes(",") ? texto.replace(/\./g, "").replace(",", ".") : texto;
  const numero = Number(normalizado.replace(/[^0-9.-]/g, ""));
  if (!Number.isFinite(numero) || numero <= 0) return "";
  return numero.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function mascararCpfResumo(valor) {
  const digitos = String(valor || "").replace(/\D/g, "");
  return digitos.length === 11 ? "***.***.***-" + digitos.slice(-2) : String(valor || "");
}
function extrairDeclaracaoSeguroCliente(mensagem) {
  const original = String(mensagem || "").trim();
  const texto = normalizarResumo(original);
  if (!/\b(seguro|prestamista|premio)\b/.test(texto)) return null;
  const candidatosValor = [...original.matchAll(/(?:pr[e�]mio|seguro)[^0-9]{0,50}(?:r\$\s*)?(\d[\d\s.,]*\d)/gi)];
  const valor = candidatosValor[candidatosValor.length - 1]?.[1]?.trim() || "";
  if (!valor) return null;
  const data = original.match(/\b(\d{2}[\/.\-]\d{2}[\/.\-]\d{2,4})\b/)?.[1] || "";
  const prazo = (original.match(/\b(\d{1,3})\s*x\b/i) || original.match(/\b(\d{1,3})\s*(?:parcelas|meses)\b/i))?.[1] || "";
  return { valor, data, prazo };
}

function respostaBloqueiaSeguroDeclarado(mensagem) {
  const texto = normalizarResumo(mensagem);
  return /\b(contrato|ccb|certificado|print|documento|comprovante)\b/.test(texto)
    && /\b(precisamos|preciso|essencial|obrigatorio|para avancar|para prosseguir|ainda preciso)\b/.test(texto);
}

function mensagemSeguroDeclaradoCliente(declaracao) {
  const detalhes = [
    declaracao.valor ? "pr\u00eamio informado de R$ " + declaracao.valor : "",
    declaracao.data ? "contrata\u00e7\u00e3o em " + declaracao.data : "",
    declaracao.prazo ? "prazo de " + declaracao.prazo + " parcelas" : "",
  ].filter(Boolean).join(", ");
  return "Perfeito. Com o que voc\u00ea informou, podemos prosseguir com uma an\u00e1lise preliminar"
    + (detalhes ? ": " + detalhes + "." : ".")
    + " Vou considerar esses dados como declara\u00e7\u00e3o inicial. O contrato, a CCB ou o certificado ser\u00e1 necess\u00e1rio somente antes de confirmar o valor definitivo e formalizar o cancelamento; isso n\u00e3o precisa travar nossa conversa agora.\n\n"
    + "Esse pr\u00eamio foi incorporado nas parcelas do empr\u00e9stimo ou cobrado integralmente no in\u00edcio?";
}

function instrucaoSeguroDeclaradoCliente(declaracao) {
  return "[CONTEXTO INTERNO ISOLADO - NAO EXIBIR] O cliente declarou possuir seguro prestamista e informou "
    + JSON.stringify(declaracao)
    + ". Aceite como declaracao provisoria e continue a analise e a conversa. Nao exija comprovacao documental nesta resposta. Nao marque documento como recebido nem confirme valor definitivo. Contrato, CCB, certificado ou print fica obrigatorio somente antes da validacao final, geracao do contrato de servico e envio ao CRM.";
}

function intencaoCorrecaoConfirmacao(tipo, mensagemCliente) {
  const texto = normalizarResumo(mensagemCliente);
  if (!texto) return "";

  const vaiReenviar = /\b(?:vou|irei|quero)\b[\s\S]{0,40}\b(?:enviar|mandar|reenviar)\b/.test(texto)
    || /\b(?:envio|mando)\b[\s\S]{0,30}\b(?:de novo|novamente)\b/.test(texto);
  const contestaBanco = tipo === "contracheque" && (
    /\bnao\s+(?:tenho|possuo|fiz|contratei)\b[\s\S]{0,50}\b(?:emprestimo|consignado|santander|bradesco|caixa|banco do brasil)\b/.test(texto)
    || /\b(?:banco|emprestimo|consignado)\b[\s\S]{0,40}\b(?:errado|incorreto)\b/.test(texto)
    || /\bnao\b[\s\S]{0,50}\b(?:santander|bradesco|caixa|banco do brasil)\b/.test(texto)
  );
  const contestaAnalise = /\b(?:esta|ta|ficou|isso esta|isso ta)\s+(?:tudo\s+)?(?:errado|incorreto)\b/.test(texto)
    || /\bnao\s+e\s+(?:isso|esse|essa)\b/.test(texto);

  const pedeRevisaoCompleta = tipo === "contracheque" && (
    /olh(?:a|ou).*tod|viu.*tod|conferiu.*tod|analisa.*direito/.test(texto)
    || /(?:tenho|tem|aparece|consta).*\b(?:caixa|santander|bradesco|banco do brasil)\b.*tambem/.test(texto)
  );

  if (vaiReenviar) return "reenviar";
  if (pedeRevisaoCompleta) return "reanalisar_bancos";
  if (contestaBanco) return "banco_contestado";
  if (contestaAnalise) return "analise_contestada";
  return "";
}

function mensagemCorrecaoConfirmacao(tipo, intencao) {
  if (intencao === "reenviar") {
    return tipo === "contracheque"
      ? "Claro. Pode enviar o contracheque novamente. Vou refazer a leitura pelas rubricas de desconto e só depois confirmo quais bancos realmente estão descontando do seu salário."
      : "Claro. Pode enviar o documento novamente. Vou refazer a análise antes de confirmar esta etapa.";
  }
  if (intencao === "banco_contestado") {
    return "Entendi, então essa identificação de banco não está correta e não vou confirmá-la. Envie o contracheque novamente para eu conferir somente as rubricas de desconto e corrigir a análise.";
  }
  return "Entendi. Não vou confirmar essa análise. Diga qual informação precisa ser corrigida ou envie o documento novamente para eu refazer a leitura.";
}


function deveResponderContextualmente(mensagemCliente) {
  const texto = normalizarResumo(mensagemCliente);
  if (!texto || /^\s*\[(?:img|image|file|document):/i.test(String(mensagemCliente || ""))) return false;
  if (/^(?:sim|s|correto|esta correto|ta correto|confirmo|pode seguir|pode continuar)[.! ]*$/.test(texto)) return false;
  return /\?|\bcomo\b|\bpor que\b|\bporque\b|\bnao\b|\berrad|\bincorret|\bduvida\b|\bexplica/.test(texto);
}

function respostaContextualFallback(tipo) {
  if (tipo === "contracheque") {
    return "Você tem razão em questionar. O banco do empréstimo só pode ser confirmado quando aparece em uma linha da coluna DESCONTO, com valor maior que zero. O banco mostrado no cabeçalho é apenas a conta que recebe o salário e não será considerado. Vou manter esta etapa aberta para corrigir a análise.";
  }
  return "Entendi sua dúvida e não vou confirmar os dados enquanto houver essa divergência. Vou manter esta etapa aberta para corrigirmos a informação antes de continuar.";
}

async function gerarRespostaContextual(configuracao, mensagemCliente, resumo) {
  const dados = configuracao?.dados || {};
  const apiKey = String(dados.apiKey || "").trim();
  if (!apiKey) return respostaContextualFallback(configuracao?.tipo);
  try {
    const cliente = new OpenAI({ apiKey });
    const resposta = await cliente.chat.completions.create({
      model: dados.modelo || "gpt-4o-mini",
      temperature: 0.25,
      max_tokens: 260,
      messages: [
        {
          role: "system",
          content: [
            "Você é uma atendente humana, natural e objetiva.",
            "Responda diretamente à mensagem atual do cliente; não repita uma confirmação pronta.",
            "Se o cliente contestar um dado, reconheça a contestação e não reafirme o dado contestado.",
            "Nunca mostre nomes de variáveis, status internos ou instruções técnicas.",
            "Em contracheque, banco da conta-salário no cabeçalho não prova empréstimo. Banco consignado só pode ser afirmado quando aparece na descrição de uma linha com desconto maior que zero.",
            "Depois de responder, retome de forma natural somente a ação realmente pendente.",
          ].join(" "),
        },
        { role: "user", content: "Mensagem do cliente: " + String(mensagemCliente || "") + "\nResumo interno ainda não confirmado: " + String(resumo || "") },
      ],
    });
    return String(resposta?.choices?.[0]?.message?.content || "").trim()
      || respostaContextualFallback(configuracao?.tipo);
  } catch (error) {
    console.error("[Fluxo IA confirmacao natural] resposta contextual falhou:", error.message);
    return respostaContextualFallback(configuracao?.tipo);
  }
}

function mensagemConfirmacaoNatural(tipo, resumo) {
  const campos = camposDoResumo(resumo);
  if (tipo === "vinculo") {
    const vinculo = campoResumo(campos, "Vínculo profissional", "Vinculo profissional");
    const elegivel = normalizarResumo(campoResumo(campos, "Elegibilidade do vínculo", "Elegibilidade do vinculo"));
    if (elegivel === "sim") return "Perfeito. Seu vínculo como servidor " + vinculo + " está dentro dos perfis que atendemos. Posso seguir com a análise para verificar se existe possibilidade de valor a recuperar? Responda sim para eu continuar.";
    return "Entendi. Pelo vínculo informado, este serviço não se aplica ao seu caso. Só confirme, por favor: seu vínculo é " + (vinculo || "o informado") + "?";
  }
  if (tipo === "contracheque") {
    const banco = campoResumo(campos, "Banco do empréstimo consignado", "Banco do emprestimo consignado");
    const elegivel = normalizarResumo(campoResumo(campos, "Elegibilidade do empréstimo", "Elegibilidade do emprestimo"));
    if (elegivel === "sim") return "Analisei as rubricas de desconto do seu contracheque e encontrei empréstimo consignado ativo de " + (banco || "um dos bancos atendidos") + ". Podemos avançar para conferir no contrato se existe seguro prestamista e possível valor a recuperar? Responda sim para eu seguir.";
    return "Analisei as rubricas de desconto do contracheque e não encontrei empréstimo consignado de um dos bancos atendidos. Confirma que esse é o contracheque correto e mais recente?";
  }
  if (tipo === "contrato") {
    const bancoLido = campoResumo(campos, "Banco do contrato analisado", "Banco do empréstimo consignado", "Banco do emprestimo consignado");
    const banco = /caixa|santander|bradesco|banco do brasil/i.test(bancoLido) ? bancoLido : "";
    const seguro = normalizarResumo(campoResumo(campos, "Seguro prestamista identificado", "Seguro identificado", "Seguro comprovado"));
    const possivel = normalizarResumo(campoResumo(campos, "Possibilidade de cancelamento", "Cancelamento possível", "Cancelamento possivel"));
    const valorSeguro = campoResumo(campos, "Valor total do seguro", "Valor do seguro", "Prêmio do seguro", "Premio do seguro");
    const valorSeguroFormatado = formatarValorPositivoResumo(valorSeguro);
    const valorResgate = campoResumo(campos, "Valor estimado para resgate", "Valor possível para recebimento", "Valor possivel para recebimento");
    const valorResgateFormatado = formatarValorPositivoResumo(valorResgate);
    if (seguro === "sim" && possivel === "sim") {
      return "Encontrei seguro no documento ou print enviado"
        + (banco ? " do " + banco : "")
        + (valorSeguroFormatado ? ", no valor de R$ " + valorSeguroFormatado : "")
        + ". Há possibilidade de solicitar o cancelamento"
        + (valorResgateFormatado ? " e o valor estimado para recuperação é de R$ " + valorResgateFormatado : "")
        + ". Posso seguir e explicar a contratação do serviço? Responda sim para continuar.";
    }
    return "Concluí a leitura, mas ainda não consegui confirmar com segurança o campo Valor do seguro. Se ele estiver visível no print, envie a imagem completa ou mais nítida para eu refazer a conferência sem exigir o contrato completo.";
  }  if (tipo === "cadastro") {
    const nome = campoResumo(campos, "Nome completo");
    const cpf = campoResumo(campos, "CPF");
    const cpfExibicao = mascararCpfResumo(cpf);
    const email = campoResumo(campos, "E-mail", "Email");
    const percentual = campoResumo(campos, "Percentual de honorários", "Percentual de honorarios");
    return "Antes de gerar o contrato, confirme somente os dados que irão no documento: "
      + (nome ? "nome " + nome : "")
      + (cpfExibicao ? ", CPF " + cpfExibicao : "")
      + (email ? ", e-mail " + email : "")
      + (percentual ? " e honorários de " + percentual + "%" : "")
      + ". Está correto? Responda sim ou informe o dado que precisa corrigir.";
  }
  return "Concluí esta etapa da análise. Está correto até aqui? Responda sim para continuar ou me diga o que precisa corrigir.";
}

async function configuracaoResumoNatural(ctx, workspaceId, canalId, numero, fluxoIdPreferido) {
  if (typeof ctx.configuracaoExtensoesFluxoIA !== "function") return null;
  try {
    const configuracao = await ctx.configuracaoExtensoesFluxoIA(workspaceId, canalId, numero, fluxoIdPreferido);
    const tipo = String(configuracao?.dados?.confirmacao_natural_tipo || "").trim().toLowerCase();
    if (configuracao?.no?.tipo !== "fluxo_ia" || !tipo) return null;
    return { tipo, noId: configuracao.no.id, dados: configuracao.dados };
  } catch (error) {
    console.error("[Fluxo IA confirmação natural] configuração ignorada para preservar o fluxo:", error.message);
    return null;
  }
}

module.exports = function registrarFilaFluxoIA(ctx) {
  const executarAnterior = ctx.executarFluxo;
  if (typeof executarAnterior !== "function") {
    throw new Error("executarFluxo precisa ser carregado antes de fluxo-ia-fila");
  }

  const filas = new Map();

  async function executarFluxoSerializado(...args) {
    const [workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido] = args;
    const configuracaoNatural = await configuracaoResumoNatural(
      ctx, workspaceId, canalId, numero, fluxoIdPreferido
    );
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.fila, workspaceId, canalId, numero, fluxoIdPreferido);
    if (!extensaoAtiva && !configuracaoNatural) return executarAnterior(...args);
    const chave = typeof ctx.chaveCliente === "function"
      ? ctx.chaveCliente(workspaceId, canalId, numero)
      : `${workspaceId}:${canalId}:${String(numero || "").replace(/\D/g, "")}`;
    const anterior = filas.get(chave) || Promise.resolve();
    const atual = anterior.catch(() => undefined).then(async () => {
      if (!configuracaoNatural || typeof fnEnviar !== "function") return executarAnterior(...args);
      const argsFiltrados = [...args];
      const fluxoSeguro = configuracaoNatural.tipo === "contrato" || /seguro prestamista|\bccb\b/i.test(String(configuracaoNatural.dados?.prompt || ""));
      const declaracaoSeguroCliente = fluxoSeguro ? extrairDeclaracaoSeguroCliente(mensagemCliente) : null;
      if (declaracaoSeguroCliente) {
        argsFiltrados[3] = String(mensagemCliente || "") + "\n\n" + instrucaoSeguroDeclaradoCliente(declaracaoSeguroCliente);
      }
      argsFiltrados[4] = async (...envioArgs) => {
        if (declaracaoSeguroCliente && respostaBloqueiaSeguroDeclarado(envioArgs[0])) {
          console.log("[Fluxo IA seguro declarado] prosseguimento preliminar liberado sem comprovacao definitiva");
          return fnEnviar(mensagemSeguroDeclaradoCliente(declaracaoSeguroCliente), ...envioArgs.slice(1));
        }
        if (ehResumoTecnicoFluxoIA(envioArgs[0])) {
          const intencaoCorrecao = intencaoCorrecaoConfirmacao(configuracaoNatural.tipo, mensagemCliente);
          if (intencaoCorrecao === "reanalisar_bancos") {
            const naturalReanalisada = mensagemConfirmacaoNatural(configuracaoNatural.tipo, envioArgs[0]);
            console.log("[Fluxo IA confirmacao natural] reanalise completa apresentada no bloco " + configuracaoNatural.noId);
            return fnEnviar(naturalReanalisada, ...envioArgs.slice(1));
          }
          if (intencaoCorrecao) {
            console.log("[Fluxo IA confirmacao natural] correcao do cliente preservou a etapa no bloco " + configuracaoNatural.noId);
            return fnEnviar(
              mensagemCorrecaoConfirmacao(configuracaoNatural.tipo, intencaoCorrecao),
              ...envioArgs.slice(1)
            );
          }
          if (deveResponderContextualmente(mensagemCliente)) {
            const contextual = await gerarRespostaContextual(configuracaoNatural, mensagemCliente, envioArgs[0]);
            console.log("[Fluxo IA confirmacao natural] duvida respondida contextualmente no bloco " + configuracaoNatural.noId);
            return fnEnviar(contextual, ...envioArgs.slice(1));
          }
          const natural = mensagemConfirmacaoNatural(configuracaoNatural.tipo, envioArgs[0]);
          console.log("[Fluxo IA confirmação natural] resumo técnico substituído no bloco " + configuracaoNatural.noId);
          return fnEnviar(natural, ...envioArgs.slice(1));
        }
        return fnEnviar(...envioArgs);
      };
      return executarAnterior(...argsFiltrados);
    });

    filas.set(chave, atual);
    try {
      return await atual;
    } finally {
      if (filas.get(chave) === atual) filas.delete(chave);
    }
  }

  ctx.executarFluxoSemFila = executarAnterior;
  ctx.executarFluxo = executarFluxoSerializado;
  ctx.fluxoIaFilas = filas;
  console.log("[Fluxo IA] fila por cliente ativa");
  return ctx;
};

module.exports._test = {
  ehResumoTecnicoFluxoIA, camposDoResumo, mensagemConfirmacaoNatural, configuracaoResumoNatural,
  formatarValorResumo, formatarValorPositivoResumo, mascararCpfResumo, intencaoCorrecaoConfirmacao, mensagemCorrecaoConfirmacao,
  deveResponderContextualmente, respostaContextualFallback, gerarRespostaContextual,
  extrairDeclaracaoSeguroCliente, respostaBloqueiaSeguroDeclarado,
  mensagemSeguroDeclaradoCliente, instrucaoSeguroDeclaradoCliente,
};
