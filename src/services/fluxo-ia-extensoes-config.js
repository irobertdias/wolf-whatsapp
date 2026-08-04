"use strict";

const CACHE_TTL_MS = 5000;

const CHAVES = Object.freeze({
  mestre: "extensoes_ia_ativas",
  normalizadores: "ext_normalizadores_ativa",
  crm: "ext_crm_ativa",
  retomada: "ext_retomada_ativa",
  followups: "ext_followups_ativa",
  consultaNegativa: "ext_consulta_negativa_ativa",
  fila: "ext_fila_ativa",
  multimidia: "ext_multimidia_ativa",
});
const CHAVES_VISIVEIS = Object.freeze({
  [CHAVES.followups]: "followups_extensao_ativa",
  [CHAVES.multimidia]: "midia_ia_extensao_ativa",
});

function opcaoAtiva(valor) {
  return valor === true
    || valor === 1
    || String(valor || "").trim().toLowerCase() === "true";
}

function listarConsultas(dados) {
  return Array.isArray(dados?.consultas) ? dados.consultas : [];
}

function consultaNegativaConfigurada(dados) {
  return listarConsultas(dados).some((consulta) =>
    consulta?.retorno_negativo_aplicar_etiqueta === true
    || consulta?.retorno_negativo_finalizar_atendimento === true
    || consulta?.acao_indisponibilidade === "finalizar"
  );
}

function configuracaoAtiva(dados, chave) {
  if (!dados || typeof dados !== "object") return false;
  if (!Object.values(CHAVES).includes(chave) || chave === CHAVES.mestre) {
    return false;
  }
  if (chave === CHAVES.consultaNegativa && consultaNegativaConfigurada(dados)) {
    return true;
  }
  const chaveVisivel = CHAVES_VISIVEIS[chave];
  if (chaveVisivel && Object.prototype.hasOwnProperty.call(dados, chaveVisivel)) {
    return opcaoAtiva(dados[chaveVisivel]);
  }
  return opcaoAtiva(dados[CHAVES.mestre]) && opcaoAtiva(dados[chave]);
}

function listarNos(valor) {
  if (Array.isArray(valor)) return valor;
  if (typeof valor !== "string") return [];
  try {
    const convertido = JSON.parse(valor);
    return Array.isArray(convertido) ? convertido : [];
  } catch {
    return [];
  }
}

module.exports = function carregarConfiguracaoExtensoesFluxoIA(ctx) {
  const cache = new Map();

  async function buscarFluxo(workspaceId, fluxoId) {
    let consulta = ctx.supabase
      .from("fluxos")
      .select("id,workspace_id,nos,ativo")
      .eq("workspace_id", workspaceId);

    if (fluxoId) consulta = consulta.eq("id", fluxoId);
    else consulta = consulta.eq("ativo", true).limit(1);

    const { data, error } = await consulta.maybeSingle();
    if (error) throw error;
    return data || null;
  }

  async function resolverConfiguracao(
    workspaceId,
    canalId,
    numero,
    fluxoIdPreferido = null
  ) {
    const chaveCache = [
      workspaceId || "",
      canalId || "",
      numero || "",
      fluxoIdPreferido || "",
    ].join("|");
    const existente = cache.get(chaveCache);
    if (existente && Date.now() - existente.em < CACHE_TTL_MS) {
      return existente.valor;
    }

    let sessao = null;
    const buscarSessaoBase =
      typeof ctx.buscarSessaoFluxoSemContinuacaoCrm === "function"
        ? ctx.buscarSessaoFluxoSemContinuacaoCrm
        : ctx.buscarSessaoFluxo;
    if (typeof buscarSessaoBase === "function" && canalId && numero) {
      sessao = await buscarSessaoBase(workspaceId, canalId, numero);
    }

    const fluxoId = fluxoIdPreferido || sessao?.fluxo_id || null;
    const fluxo = await buscarFluxo(workspaceId, fluxoId);
    const nos = listarNos(fluxo?.nos);
    // Só usa a config do nó em que a sessão realmente está. Cair para "o
    // primeiro fluxo_ia do fluxo inteiro" quando a sessão está em outra etapa
    // aplicava regras (mídia, consulta negativa, fila) de um nó errado —
    // causa de dado gravado no campo errado quando o cliente manda algo fora
    // da etapa esperada.
    const no = sessao?.no_atual
      ? nos.find((item) => item?.id === sessao.no_atual && item?.tipo === "fluxo_ia") || null
      : null;
    const dados = no?.dados && typeof no.dados === "object" ? no.dados : {};
    const valor = { fluxo, sessao, no, dados };

    cache.set(chaveCache, { em: Date.now(), valor });
    return valor;
  }

  ctx.CHAVES_EXTENSOES_FLUXO_IA = CHAVES;
  ctx.configuracaoExtensoesFluxoIA = resolverConfiguracao;
  ctx.extensaoFluxoIAAtiva = async function extensaoFluxoIAAtiva(
    chave,
    workspaceId,
    canalId,
    numero,
    fluxoIdPreferido = null
  ) {
    if (process.env.FLUXO_IA_EXTENSOES_ENABLED === "false") return false;
    if (!Object.values(CHAVES).includes(chave) || chave === CHAVES.mestre) {
      return false;
    }

    try {
      const { dados } = await resolverConfiguracao(
        workspaceId,
        canalId,
        numero,
        fluxoIdPreferido
      );
      return configuracaoAtiva(dados, chave);
    } catch (error) {
      console.error(`[Extensões IA] falha fechada em ${chave}:`, error.message);
      return false;
    }
  };
  ctx.invalidarConfiguracaoExtensoesFluxoIA = () => cache.clear();

  console.log("[Extensões IA] controle isolado carregado; extensões desligadas por padrão");
  return ctx;
};

module.exports._test = {
  CHAVES,
  CHAVES_VISIVEIS,
  opcaoAtiva,
  listarConsultas,
  consultaNegativaConfigurada,
  configuracaoAtiva,
  listarNos,
};
