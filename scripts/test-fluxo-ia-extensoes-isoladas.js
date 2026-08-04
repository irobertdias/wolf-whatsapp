"use strict";

const assert = require("assert");
const carregarExtensoes = require("../src/services/fluxo-ia-extensoes-config.js");
const { CHAVES, configuracaoAtiva } = carregarExtensoes._test;

assert.strictEqual(configuracaoAtiva({}, CHAVES.followups), false);
assert.strictEqual(
  configuracaoAtiva({ [CHAVES.followups]: true }, CHAVES.followups),
  false
);
assert.strictEqual(
  configuracaoAtiva(
    { [CHAVES.mestre]: true, [CHAVES.followups]: true },
    CHAVES.followups
  ),
  true
);
assert.strictEqual(
  configuracaoAtiva(
    { [CHAVES.mestre]: true, [CHAVES.followups]: true },
    CHAVES.multimidia
  ),
  false
);
assert.strictEqual(
  configuracaoAtiva(
    { [CHAVES.mestre]: true, [CHAVES.followups]: true },
    "ext_desconhecida"
  ),
  false
);assert.strictEqual(
  configuracaoAtiva({ followups_extensao_ativa: true }, CHAVES.followups),
  true
);
assert.strictEqual(
  configuracaoAtiva({ midia_ia_extensao_ativa: true }, CHAVES.multimidia),
  true
);
assert.strictEqual(
  configuracaoAtiva(
    {
      [CHAVES.mestre]: true,
      [CHAVES.followups]: true,
      followups_extensao_ativa: false,
    },
    CHAVES.followups
  ),
  false
);

assert.strictEqual(
  configuracaoAtiva(
    { consultas: [{ retorno_negativo_finalizar_atendimento: true }] },
    CHAVES.consultaNegativa
  ),
  true
);
assert.strictEqual(
  configuracaoAtiva(
    { consultas: [{ retorno_negativo_aplicar_etiqueta: true }] },
    CHAVES.consultaNegativa
  ),
  true
);
assert.strictEqual(
  configuracaoAtiva(
    { consultas: [{ acao_indisponibilidade: "finalizar" }] },
    CHAVES.consultaNegativa
  ),
  true
);
assert.strictEqual(
  configuracaoAtiva(
    { consultas: [{ retorno_negativo_finalizar_atendimento: false }] },
    CHAVES.consultaNegativa
  ),
  false
);
assert.strictEqual(
  configuracaoAtiva({ consultas: [{}] }, CHAVES.fila),
  false
);

async function validarBuscaBaseSemRecursao() {
  let chamadasBase = 0;
  const fluxo = {
    id: "fluxo_teste",
    workspace_id: "workspace_teste",
    ativo: true,
    nos: [
      {
        id: "no_ia",
        tipo: "fluxo_ia",
        dados: { [CHAVES.mestre]: true, [CHAVES.crm]: true },
      },
    ],
  };
  const consulta = {
    select() { return this; },
    eq() { return this; },
    limit() { return this; },
    async maybeSingle() { return { data: fluxo, error: null }; },
  };
  const ctx = {
    supabase: { from() { return consulta; } },
    async buscarSessaoFluxo() {
      chamadasBase += 1;
      return { fluxo_id: fluxo.id, no_atual: "no_ia" };
    },
  };

  carregarExtensoes(ctx);
  ctx.buscarSessaoFluxoSemContinuacaoCrm = ctx.buscarSessaoFluxo;
  ctx.buscarSessaoFluxo = async function wrapperCrmNaoDeveSerChamado() {
    throw new Error("recursao pela busca envelopada do CRM");
  };

  const ativa = await ctx.extensaoFluxoIAAtiva(
    CHAVES.crm,
    "workspace_teste",
    "97",
    "5562999999999"
  );
  assert.strictEqual(ativa, true);
  assert.strictEqual(chamadasBase, 1);
}

validarBuscaBaseSemRecursao()
  .then(() => {
    console.log(
      "FLUXO_IA_EXTENSOES_OK: mestre, isolamento, falha fechada e busca CRM sem recursao validados"
    );
  })
  .catch((error) => {
    console.error("FLUXO_IA_EXTENSOES_ERRO:", error.stack || error);
    process.exit(1);
  });
