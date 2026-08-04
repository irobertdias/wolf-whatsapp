"use strict";

const TIMEOUT_ESCOLHA_MS = 30 * 60 * 1000;
const escolhasPendentes = new Map();

function normalizar(valor) {
  return String(valor || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function decisaoDoCliente(mensagem, perguntaNovoCadastroPendente = false) {
  const n = normalizar(mensagem);
  if (perguntaNovoCadastroPendente) {
    if (/^(nao|n|negativo|nao quero|prefiro continuar|quero continuar|vamos continuar|continue|continua|1|opcao 1|primeira opcao)[.! ]*$/.test(n)) return "continuar";
    if (/^(sim|s|positivo|quero|quero sim|pode|pode sim|isso|isso mesmo|vamos|vamos sim|claro|com certeza|2|opcao 2|segunda opcao)[.! ]*$/.test(n)) return "novo";
  }
  if (/\b(novo cadastro|nova venda|novo pedido|comecar de novo|iniciar de novo|cadastrar outra pessoa|outro cliente|zerar cadastro)\b/.test(n)) return "novo";
  if (/\b(continuar|continua|retomar|onde parou|mesmo cadastro|mesma venda|mesmo pedido|corrigir cadastro|trocar cpf|novo cpf|cpf reprovado)\b/.test(n)) return "continuar";
  return null;
}

function chave(ctx, workspaceId, canalId, numero) {
  if (typeof ctx.chaveCliente === "function") return ctx.chaveCliente(workspaceId, canalId, numero);
  return `${workspaceId}:${canalId}:${String(numero || "").replace(/\D/g, "")}`;
}

async function sessoesDoCliente(ctx, workspaceId, canalId, numero) {
  const numerosEquivalentes = typeof ctx.variantesNumeroCliente === "function"
    ? ctx.variantesNumeroCliente(numero)
    : [...new Set([String(numero || ""), String(numero || "").replace(/\D/g, ""), `+${String(numero || "").replace(/\D/g, "")}`])];
  let query = ctx.supabase.from("fluxo_sessoes").select("*")
    .eq("workspace_id", workspaceId)
    .in("numero", numerosEquivalentes)
    .order("updated_at", { ascending: false }).limit(20);
  if (canalId) query = query.or(`canal_id.eq.${canalId},canal_id.is.null`);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

function sessaoAtivaAguardando(sessoes) {
  return sessoes.find((s) => s.status === "ativo" && s.aguardando_input === true && s.no_atual);
}

function sessaoRecuperavel(sessoes) {
  return sessoes.find((s) => s.no_atual && s.aguardando_input === true && s.fluxo_id);
}

async function reativarSessao(ctx, sessao, sessoes) {
  const idsOutrasAtivas = sessoes.filter((s) => s.id !== sessao.id && s.status === "ativo").map((s) => s.id);
  if (idsOutrasAtivas.length) {
    // Zera aguardando_input/no_atual/tipo_input_aguardado junto com o status.
    // Sem isso, sessaoRecuperavel() (que não filtra por status) continuava
    // oferecendo essas sessões finalizadas pra retomada — revivendo etapas
    // que o cliente já tinha abandonado explicitamente.
    const { error } = await ctx.supabase.from("fluxo_sessoes").update({
      status: "finalizado", aguardando_input: false, no_atual: null, tipo_input_aguardado: null,
      updated_at: new Date().toISOString(),
    }).in("id", idsOutrasAtivas);
    if (error) throw error;
  }
  const { error } = await ctx.supabase.from("fluxo_sessoes").update({
    status: "ativo", aguardando_input: true, tipo_input_aguardado: sessao.tipo_input_aguardado || "fluxo_ia",
    updated_at: new Date().toISOString(),
  }).eq("id", sessao.id);
  if (error) throw error;
}

async function limparParaNovoCadastro(ctx, workspaceId, canalId, numero, sessoes) {
  const idsAtivas = sessoes.filter((s) => s.status === "ativo").map((s) => s.id);
  if (idsAtivas.length) {
    // Mesmo motivo do reativarSessao: zerar aguardando_input/no_atual impede
    // que essa sessão "novo cadastro" volte a aparecer como recuperável numa
    // visita futura do cliente.
    const { error } = await ctx.supabase.from("fluxo_sessoes").update({
      status: "finalizado", aguardando_input: false, no_atual: null, tipo_input_aguardado: null,
      updated_at: new Date().toISOString(),
    }).in("id", idsAtivas);
    if (error) throw error;
  }
  const numeroTexto = String(numero || "").trim();
  const numeroDigitos = numeroTexto.replace(/\D/g, "");
  const numerosEquivalentes = typeof ctx.variantesNumeroCliente === "function"
    ? ctx.variantesNumeroCliente(numero)
    : [...new Set([numeroTexto, numeroDigitos, numeroDigitos ? `+${numeroDigitos}` : ""].filter(Boolean))];
  let apagar = ctx.supabase.from("fluxo_variaveis").delete().eq("workspace_id", workspaceId).in("numero", numerosEquivalentes);
  if (canalId) apagar = apagar.or(`canal_id.eq.${canalId},canal_id.is.null`);
  const { error } = await apagar;
  if (error) throw error;
}

module.exports = function carregar_fluxo_ia_retomada(ctx) {
  const executarAnterior = ctx.executarFluxo;
  if (typeof executarAnterior !== "function") throw new Error("executarFluxo precisa ser carregado antes de fluxo-ia-retomada");

  async function executarFluxoComRetomada(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.retomada, workspaceId, canalId, numero, fluxoIdPreferido);
    if (!extensaoAtiva || process.env.FLUXO_IA_RETOMADA_ENABLED === "false" || opts.forcarNovaSessao) {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }
    const id = chave(ctx, workspaceId, canalId, numero);
    try {
      const sessoes = await sessoesDoCliente(ctx, workspaceId, canalId, numero);
      const ativa = sessaoAtivaAguardando(sessoes);
      if (ativa) {
        await reativarSessao(ctx, ativa, sessoes);
        const decisaoExplicita = decisaoDoCliente(mensagemCliente, false);
        escolhasPendentes.delete(id);
        if (decisaoExplicita === "novo") {
          await limparParaNovoCadastro(ctx, workspaceId, canalId, numero, sessoes);
          return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, { ...opts, forcarNovaSessao: true });
        }
        return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
      }

      const pendente = escolhasPendentes.get(id);
      const escolhaValida = Boolean(pendente && Date.now() - pendente.criadoEm <= TIMEOUT_ESCOLHA_MS);
      const decisao = decisaoDoCliente(mensagemCliente, escolhaValida);
      const recuperavel = sessaoRecuperavel(sessoes);
      if (!recuperavel) {
        escolhasPendentes.delete(id);
        return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
      }

      if (!escolhaValida && !decisao) {
        escolhasPendentes.set(id, { criadoEm: Date.now(), sessaoId: recuperavel.id });
        await fnEnviar("Vi que você já tem um atendimento anterior por aqui 😊 Você quer iniciar um novo cadastro?\n\nResponda *sim* para começar um cadastro novo ou *não* para continuar exatamente de onde parou.");
        return true;
      }

      if (!decisao) {
        await fnEnviar("Só para eu seguir do jeito certo 😊 Você quer iniciar um novo cadastro? Responda *sim* para começar outro ou *não* para continuar o anterior.");
        return true;
      }

      escolhasPendentes.delete(id);
      if (decisao === "novo") {
        await limparParaNovoCadastro(ctx, workspaceId, canalId, numero, sessoes);
        return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, { ...opts, forcarNovaSessao: true });
      }

      const sessaoEscolhida = sessoes.find((s) => s.id === pendente?.sessaoId) || recuperavel;
      await reativarSessao(ctx, sessaoEscolhida, sessoes);
      return executarAnterior(
        workspaceId, sessaoEscolhida.canal_id || canalId, sessaoEscolhida.numero || numero,
        mensagemCliente,
        fnEnviar, sessaoEscolhida.fluxo_id || fluxoIdPreferido, opts
      );
    } catch (error) {
      escolhasPendentes.delete(id);
      console.error("[Retomada IA] módulo ignorado para preservar o fluxo principal:", error.message);
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }
  }

  ctx.executarFluxoSemRetomada = executarAnterior;
  ctx.executarFluxo = executarFluxoComRetomada;
  ctx.classificarDecisaoRetomada = decisaoDoCliente;
  console.log("[Retomada IA] módulo isolado carregado (desative com FLUXO_IA_RETOMADA_ENABLED=false)");
  return ctx;
};

module.exports._test = { normalizar, decisaoDoCliente };
