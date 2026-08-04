"use strict";

const NOME_TRAVA = "__fluxo_ia_consulta_negativa_pendente";

function normalizar(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function resultadoIndisponivel(texto) {
  const n = normalizar(texto);
  return /\bnao\s+(?:temos|ha|existe|possui)\s+(?:disponibilidade|disnibilidade|cobertura)\b/.test(n)
    || /\bsem\s+(?:disponibilidade|disnibilidade|cobertura)\b/.test(n)
    || /\b(?:disponibilidade|cobertura)\s+indisponivel\b/.test(n);
}

function extrairCep(texto) {
  const match = String(texto || "").match(/(?:^|\D)(\d{5}[.\s-]?\d{3})(?:\D|$)/);
  return match ? match[1].replace(/\D/g, "") : null;
}

function pedeNovoCadastro(texto) {
  return /\b(novo cadastro|nova venda|novo pedido|comecar de novo|iniciar de novo|reiniciar atendimento)\b/.test(normalizar(texto));
}

function numeroLimpo(numero) {
  return String(numero || "").replace(/\D/g, "");
}

function deveFinalizarNegativo(consulta = {}) {
  return consulta.retorno_negativo_finalizar_atendimento === true
    || consulta.acao_indisponibilidade === "finalizar";
}

function mensagemConfiguradaNegativa(consulta = {}) {
  return String(consulta.retorno_negativo_mensagem || consulta.mensagem_indisponibilidade || "").trim();
}

async function obterTrava(ctx, workspaceId, canalId, numero) {
  let query = ctx.supabase.from("fluxo_variaveis")
    .select("valor,canal_id,updated_at")
    .eq("workspace_id", workspaceId)
    .eq("numero", numeroLimpo(numero))
    .eq("nome", NOME_TRAVA);
  if (canalId) query = query.or(`canal_id.eq.${canalId},canal_id.is.null`);
  const { data, error } = await query.order("updated_at", { ascending: false }).limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

async function removerTrava(ctx, workspaceId, canalId, numero) {
  let query = ctx.supabase.from("fluxo_variaveis").delete()
    .eq("workspace_id", workspaceId)
    .eq("numero", numeroLimpo(numero))
    .eq("nome", NOME_TRAVA);
  if (canalId) query = query.or(`canal_id.eq.${canalId},canal_id.is.null`);
  const { error } = await query;
  if (error) throw error;
}

async function registrarTrava(ctx, workspaceId, canalId, numero) {
  await removerTrava(ctx, workspaceId, canalId, numero);
  const { error } = await ctx.supabase.from("fluxo_variaveis").upsert({
    workspace_id: workspaceId,
    canal_id: canalId || null,
    numero: numeroLimpo(numero),
    nome: NOME_TRAVA,
    valor: JSON.stringify({ motivo: "indisponibilidade", criado_em: new Date().toISOString() }),
    updated_at: new Date().toISOString(),
  }, { onConflict: "workspace_id,canal_id,numero,nome" });
  if (error) throw error;
}

async function buscarConfigNegativa(ctx, workspaceId, canalId, numero) {
  const sessao = await ctx.buscarSessaoFluxo(workspaceId, canalId, numero);
  if (!sessao?.fluxo_id || !sessao?.no_atual) return null;
  const { data: fluxo, error } = await ctx.supabase.from("fluxos")
    .select("id,workspace_id,nos")
    .eq("id", sessao.fluxo_id)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error || !fluxo) return null;
  const no = (fluxo.nos || []).find(item => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
  const consultas = Array.isArray(no?.dados?.consultas) ? no.dados.consultas : [];
  const consulta = consultas.find(item =>
    item?.retorno_negativo_aplicar_etiqueta === true
    || item?.retorno_negativo_finalizar_atendimento === true
    || item?.acao_indisponibilidade === "finalizar"
    || String(item?.retorno_negativo_mensagem || item?.mensagem_indisponibilidade || "").trim()
  );
  return consulta ? { sessao, consulta } : null;
}

async function aplicarEtiquetaNegativa(ctx, workspaceId, numero, consulta) {
  if (consulta?.retorno_negativo_aplicar_etiqueta !== true) return;
  const nome = String(consulta.retorno_negativo_nome_etiqueta || "SEM VIABILIDADE").trim();
  const etiquetaId = await ctx.buscarOuCriarEtiqueta(workspaceId, nome, "#dc2626", "⛔");
  if (etiquetaId) await ctx.aplicarEtiquetaAtendimento(workspaceId, numero, etiquetaId);
}

async function finalizarNegativo(ctx, workspaceId, canalId, numero) {
  await ctx.finalizarSessaoFluxo(workspaceId, numero);
  const limpo = numeroLimpo(numero);

  // A rotina original finaliza pelo numero exatamente como foi recebido. Sessoes
  // antigas podem estar gravadas com ou sem "+"; garanta o encerramento das duas
  // formas aqui, sem alterar o motor principal.
  const { error: erroSessao } = await ctx.supabase
    .from("fluxo_sessoes")
    .update({
      status: "finalizado",
      aguardando_input: false,
      tipo_input_aguardado: null,
      updated_at: new Date().toISOString(),
    })
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .eq("status", "ativo")
    .in("numero", [limpo, "+" + limpo]);
  if (erroSessao) throw erroSessao;

  const agora = new Date();
  let horasBloqueio = 24;
  try {
    const { data: workspace, error: erroWorkspace } = await ctx.supabase
      .from("workspaces")
      .select("bloqueio_pos_finalizacao_horas")
      .eq("username", workspaceId)
      .maybeSingle();
    if (erroWorkspace) throw erroWorkspace;
    const configurado = Number(workspace?.bloqueio_pos_finalizacao_horas);
    if (Number.isFinite(configurado) && configurado >= 0) horasBloqueio = configurado;
  } catch (erro) {
    console.error("[Consulta IA Guard] erro ao ler período de bloqueio; usando 24h:", erro?.message || erro);
  }

  const bloqueadoAte = horasBloqueio > 0
    ? new Date(agora.getTime() + horasBloqueio * 60 * 60 * 1000).toISOString()
    : null;

  const filtroAtendimento = ctx.supabase
    .from("atendimentos")
    .update({
      status: "resolvido",
      bloqueado_ia: true,
      bloqueado_fluxo: true,
      bloqueado_typebot: true,
      bloqueado_contato: horasBloqueio > 0,
      bloqueado_ate: bloqueadoAte,
      atendente_finalizou: "BOT",
      updated_at: agora.toISOString(),
    })
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .in("numero", [limpo, "+" + limpo]);

  const { error: erroAtendimento } = await filtroAtendimento;
  if (erroAtendimento) {
    const { error: erroFallback } = await ctx.supabase
      .from("atendimentos")
      .update({ status: "resolvido", bloqueado_ate: bloqueadoAte, updated_at: agora.toISOString() })
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .in("numero", [limpo, "+" + limpo]);
    if (erroFallback) throw erroFallback;
  }

  const { error: erroFollowup } = await ctx.supabase
    .from("fluxo_variaveis")
    .delete()
    .eq("workspace_id", workspaceId)
    .eq("numero", limpo)
    .eq("nome", "__wolf_followups_v1");
  if (erroFollowup) throw erroFollowup;

  console.log("[Consulta IA Guard] encerramento bloqueado até " + (bloqueadoAte || "sem período") + " (" + horasBloqueio + "h) para " + workspaceId + "/" + canalId + "/" + limpo);
}

module.exports = function carregar_fluxo_ia_consulta_guard(ctx) {
  const executarAnterior = ctx.executarFluxo;
  if (typeof executarAnterior !== "function") throw new Error("executarFluxo precisa ser carregado antes de fluxo-ia-consulta-guard");

  async function executarComProtecao(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.consultaNegativa, workspaceId, canalId, numero, fluxoIdPreferido);
    if (!extensaoAtiva || process.env.FLUXO_IA_CONSULTA_GUARD_ENABLED === "false") {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }

    let trava = null;
    try {
      trava = await obterTrava(ctx, workspaceId, canalId, numero);
    } catch (error) {
      console.error("[Consulta IA Guard] não foi possível ler a trava; fluxo principal preservado:", error.message);
    }

    const cepAtual = extrairCep(mensagemCliente);
    const reinicioExplicito = pedeNovoCadastro(mensagemCliente);

    // Antes, qualquer mensagem nesse estado que não fosse CEP nem pedido de
    // reinício recebia sempre a mesma frase fixa, ignorando o que o cliente
    // escreveu (comportamento de chatbot engessado). Agora o motor principal
    // continua respondendo normalmente; só anexamos uma nota de contexto
    // interno para ele lembrar de pedir um novo CEP quando fizer sentido.
    let mensagemParaMotor = mensagemCliente;
    if (trava && !cepAtual && !reinicioExplicito) {
      mensagemParaMotor = String(mensagemCliente || "")
        + "\n\n[CONTEXTO INTERNO DO MOTOR - NAO REPITA AO CLIENTE: a ultima consulta de disponibilidade para este cliente deu indisponivel e ele ainda nao enviou um novo CEP nem pediu para recomecar. Responda a mensagem dele normalmente e, quando fizer sentido no fluxo da conversa, peca um novo CEP com 8 digitos para tentar consultar de novo.]";
    }

    if (trava && (cepAtual || reinicioExplicito)) {
      try {
        await removerTrava(ctx, workspaceId, canalId, numero);
      } catch (error) {
        console.error("[Consulta IA Guard] não foi possível remover a trava anterior:", error.message);
      }
    }

    let contextoNegativo = null;
    try {
      contextoNegativo = await buscarConfigNegativa(ctx, workspaceId, canalId, numero);
    } catch (error) {
      console.error("[Consulta IA Guard] falha ao ler a configuracao negativa:", error.message);
    }

    let finalizarDepoisDaResposta = false;
    let respostaFinalEnviada = false;
    const enviarProtegido = async (mensagem, ...args) => {
      // Quando a configuracao manda finalizar, a primeira resposta negativa e
      // terminal. Bloqueia confirmacoes e fallbacks da mesma execucao do nucleo.
      if (respostaFinalEnviada) {
        console.log(`[Consulta IA Guard] mensagem posterior ao encerramento suprimida para ${workspaceId}/${canalId}/${numeroLimpo(numero)}`);
        return null;
      }
      if (resultadoIndisponivel(mensagem)) {
        const consulta = contextoNegativo?.consulta || {};
        const deveFinalizar = deveFinalizarNegativo(consulta);
        const personalizada = mensagemConfiguradaNegativa(consulta);
        if (personalizada) {
          mensagem = typeof ctx.substituirVariaveis === "function"
            ? ctx.substituirVariaveis(personalizada, contextoNegativo?.sessao?.variaveis || {})
            : personalizada;
        }
        try {
          await aplicarEtiquetaNegativa(ctx, workspaceId, numero, consulta);
        } catch (error) {
          console.error("[Consulta IA Guard] falha ao aplicar etiqueta negativa:", error.message);
        }
        if (deveFinalizar) {
          finalizarDepoisDaResposta = true;
          respostaFinalEnviada = true;
        } else {
          try {
            await registrarTrava(ctx, workspaceId, canalId, numero);
            console.log(`[Consulta IA Guard] indisponibilidade persistida para ${workspaceId}/${canalId}/${numeroLimpo(numero)}`);
          } catch (error) {
            console.error("[Consulta IA Guard] nao foi possivel persistir a indisponibilidade:", error.message);
          }
        }
      }
      return fnEnviar(mensagem, ...args);
    };

    // Nunca tenta executar novamente em caso de erro: o fluxo principal e chamado uma unica vez.
    const resultado = await executarAnterior(
      workspaceId, canalId, numero, mensagemParaMotor, enviarProtegido, fluxoIdPreferido, opts
    );

    if (finalizarDepoisDaResposta) {
      try {
        await removerTrava(ctx, workspaceId, canalId, numero);
        await finalizarNegativo(ctx, workspaceId, canalId, numero);
        console.log(`[Consulta IA Guard] retorno negativo finalizado para ${workspaceId}/${canalId}/${numeroLimpo(numero)}`);
      } catch (error) {
        console.error("[Consulta IA Guard] falha ao finalizar retorno negativo:", error.message);
      }
    }
    return resultado;
  }

  ctx.executarFluxo = executarComProtecao;
  ctx.protegerConsultaNegativa = executarComProtecao;
  console.log("[Consulta IA Guard] módulo isolado carregado (desative com FLUXO_IA_CONSULTA_GUARD_ENABLED=false)");
  return ctx;
};

module.exports._test = { normalizar, resultadoIndisponivel, extrairCep, pedeNovoCadastro, deveFinalizarNegativo, mensagemConfiguradaNegativa };