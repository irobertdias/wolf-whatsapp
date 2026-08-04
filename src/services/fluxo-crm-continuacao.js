"use strict";

function texto(valor) {
  return valor === null || valor === undefined ? "" : String(valor);
}

function variantesNumero(numero) {
  const original = texto(numero).trim();
  const digitos = original.replace(/\D/g, "");
  return [...new Set([original, digitos, digitos ? `+${digitos}` : ""].filter(Boolean))];
}

function sessaoAguardando(sessao) {
  return Boolean(sessao && sessao.status === "ativo" && sessao.aguardando_input === true && sessao.no_atual);
}

function sessaoConcluida(sessao) {
  return Boolean(sessao && sessao.status === "ativo" && !sessao.aguardando_input && !sessao.no_atual);
}

function escolherSessaoAguardando(sessoes) {
  return (sessoes || []).find(sessaoAguardando) || null;
}

function escolherSessaoCompativel(exata, equivalentes) {
  if (sessaoAguardando(exata)) return exata;
  return escolherSessaoAguardando(equivalentes) || exata || (equivalentes || [])[0] || null;
}

async function listarSessoesAtivas(ctx, workspaceId, canalId, numero) {
  let consulta = ctx.supabase.from("fluxo_sessoes").select("*")
    .eq("workspace_id", workspaceId)
    .in("numero", variantesNumero(numero))
    .eq("status", "ativo")
    .order("updated_at", { ascending: false })
    .limit(20);

  if (canalId !== null && canalId !== undefined && canalId !== "") {
    consulta = consulta.or(`canal_id.eq.${canalId},canal_id.is.null`);
  }

  const { data, error } = await consulta;
  if (error) throw error;
  return data || [];
}

async function finalizarSessaoPorId(ctx, id) {
  const { error } = await ctx.supabase.from("fluxo_sessoes").update({
    status: "finalizado",
    updated_at: new Date().toISOString(),
  }).eq("id", id);
  if (error) throw error;
}

async function restaurarSessaoAguardando(ctx, sessao) {
  const { error } = await ctx.supabase.from("fluxo_sessoes").update({
    status: "ativo",
    aguardando_input: true,
    updated_at: new Date().toISOString(),
  }).eq("id", sessao.id);
  if (error) throw error;
}

module.exports = function carregar_fluxo_crm_continuacao(ctx) {
  const executarAnterior = ctx.executarFluxo;
  const buscarSessaoAnterior = ctx.buscarSessaoFluxo;
  if (typeof executarAnterior !== "function") {
    throw new Error("executarFluxo precisa ser carregado antes de fluxo-crm-continuacao");
  }

  async function buscarSessaoFluxoCompativel(workspaceId, canalId, numero) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.crm, workspaceId, canalId, numero);
    if (!extensaoAtiva) {
      return typeof buscarSessaoAnterior === "function"
        ? buscarSessaoAnterior(workspaceId, canalId, numero)
        : null;
    }
    let exata = null;
    if (typeof buscarSessaoAnterior === "function") {
      exata = await buscarSessaoAnterior(workspaceId, canalId, numero);
      if (sessaoAguardando(exata)) return exata;
    }
    try {
      const equivalentes = await listarSessoesAtivas(ctx, workspaceId, canalId, numero);
      return escolherSessaoCompativel(exata, equivalentes);
    } catch (error) {
      console.error("[Continuação CRM] busca equivalente ignorada:", error.message);
      return null;
    }
  }

  async function executarFluxoComContinuacaoCrm(
    workspaceId,
    canalId,
    numero,
    mensagemCliente,
    fnEnviar,
    fluxoIdPreferido = null,
    opts = {}
  ) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.crm, workspaceId, canalId, numero, fluxoIdPreferido);
    if (!extensaoAtiva || process.env.FLUXO_CRM_CONTINUACAO_ENABLED === "false") {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }

    let sessoesAntes = [];
    let anteriorAguardando = null;
    let numeroCanonico = numero;

    try {
      sessoesAntes = await listarSessoesAtivas(ctx, workspaceId, canalId, numero);
      anteriorAguardando = escolherSessaoAguardando(sessoesAntes);

      // Uma sessao pode ter sido gravada com +55 e a mensagem chegar como 55 (ou vice-versa).
      // Usar o numero da sessao evita que o executor deixe de encontra-la sem alterar o envio.
      if (anteriorAguardando?.numero) numeroCanonico = anteriorAguardando.numero;
    } catch (error) {
      console.error("[Continuação CRM] consulta ignorada para preservar o fluxo:", error.message);
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }

    const resultado = await executarAnterior(
      workspaceId,
      canalId,
      numeroCanonico,
      mensagemCliente,
      fnEnviar,
      fluxoIdPreferido,
      opts
    );

    // Em mensagens normais, a unica intervencao deste modulo foi canonizar o numero
    // quando ja existia uma sessao aguardando. Toda a logica do vendedor permanece igual.
    if (!opts.forcarNovaSessao) return resultado;

    try {
      const sessoesDepois = await listarSessoesAtivas(ctx, workspaceId, canalId, numeroCanonico);
      const novaAguardando = escolherSessaoAguardando(sessoesDepois);

      // O novo fluxo do CRM realmente abriu uma coleta: ele passa a ser a sessao atual.
      if (novaAguardando && novaAguardando.id !== anteriorAguardando?.id) return resultado;

      const concluidaNova = sessoesDepois.find((sessao) =>
        sessao.id !== anteriorAguardando?.id && sessaoConcluida(sessao)
      );

      // Um aviso de texto do CRM nao pode destruir uma coleta que aguardava o cliente.
      if (concluidaNova) await finalizarSessaoPorId(ctx, concluidaNova.id);
      if (anteriorAguardando) {
        await restaurarSessaoAguardando(ctx, anteriorAguardando);
        console.log(`[Continuação CRM] sessão ${anteriorAguardando.id} restaurada após aviso sem coleta`);
      }
    } catch (error) {
      // O envio do CRM ja ocorreu. Falhar nesta protecao nunca repete nem cancela a mensagem.
      console.error("[Continuação CRM] não foi possível proteger a sessão anterior:", error.message);
    }

    return resultado;
  }

  ctx.executarFluxoSemContinuacaoCrm = executarAnterior;
  ctx.executarFluxo = executarFluxoComContinuacaoCrm;
  ctx.buscarSessaoFluxoSemContinuacaoCrm = buscarSessaoAnterior;
  ctx.buscarSessaoFluxo = buscarSessaoFluxoCompativel;
  ctx.protegerContinuacaoCrm = listarSessoesAtivas;
  console.log("[Continuação CRM] proteção isolada ativa (desative com FLUXO_CRM_CONTINUACAO_ENABLED=false)");
  return ctx;
};

module.exports._test = {
  variantesNumero,
  sessaoAguardando,
  sessaoConcluida,
  escolherSessaoAguardando,
  escolherSessaoCompativel,
};
