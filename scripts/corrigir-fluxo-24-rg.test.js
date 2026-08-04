const assert = require("assert");
const { corrigirFluxo } = require("./corrigir-fluxo-24-rg.js");

// Fixture minima e autocontida. O teste precisa rodar tanto no computador de
// desenvolvimento quanto no servidor, sem depender de arquivos em /outputs.
const original = {
  id: 24,
  workspace_id: "abcservicos",
  nos: [
    {
      id: "ia_negociacao",
      tipo: "fluxo_ia",
      dados: {
        variaveis: [
          { nome: "honorarios_aceitos", obrigatoria: true },
          { nome: "rg_numero", obrigatoria: true },
          { nome: "rg_validado", obrigatoria: true },
          { nome: "arquivo_rg_frente_validado", obrigatoria: false },
          { nome: "arquivo_rg_verso_validado", obrigatoria: false },
          { nome: "dados_contrato_confirmados", obrigatoria: true },
          { nome: "etapa_atendimento", obrigatoria: true },
          { nome: "resultado_final", obrigatoria: true },
        ],
      },
    },
    { id: "cond_honorarios", tipo: "condicao", dados: { condicoes: [] } },
    { id: "fim_desistencia", tipo: "fim", dados: {} },
  ],
  conexoes: [
    { id: "c1", de: "ia_negociacao", para: "cond_honorarios", saidaIndex: 0 },
    { id: "c2", de: "cond_honorarios", para: "fim_desistencia", saidaIndex: 1 },
  ],
};
const corrigido = corrigirFluxo(original);
const negociacao = corrigido.nos.find((no) => no.id === "ia_negociacao");
const nomes = negociacao.dados.variaveis.map((campo) => campo.nome);
for (const interno of ["rg_validado", "dados_contrato_confirmados", "etapa_atendimento", "resultado_final"]) {
  assert.equal(nomes.includes(interno), false, interno + " não pode ser perguntado ao cliente");
}
assert.equal(
  negociacao.dados.variaveis.find((campo) => campo.nome === "rg_numero").obrigatoria,
  false
);
for (const arquivo of ["arquivo_rg_frente_validado", "arquivo_rg_verso_validado"]) {
  assert.equal(negociacao.dados.variaveis.find((campo) => campo.nome === arquivo).obrigatoria, true);
}
const condicao = corrigido.nos.find((no) => no.id === "cond_honorarios");
assert.deepEqual(condicao.dados.condicoes.map((item) => item.variavel), [
  "honorarios_aceitos", "rg_validado", "arquivo_rg_frente_validado", "arquivo_rg_verso_validado",
]);
assert.equal(
  corrigido.conexoes.find((item) => item.de === "cond_honorarios" && item.saidaIndex === 1).para,
  "ia_negociacao",
  "dados incompletos não podem finalizar como desistência"
);
assert.equal(
  corrigido.conexoes.find((item) => item.de === "ia_negociacao" && item.saidaIndex === 0).para,
  "abc_set_dados_confirmados"
);
for (const id of ["abc_set_dados_confirmados", "abc_set_etapa_documentacao", "abc_set_resultado_apto"]) {
  assert.ok(corrigido.nos.some((no) => no.id === id && no.tipo === "variavel"));
}
const segundaPassagem = corrigirFluxo(corrigido);
assert.equal(segundaPassagem.nos.filter((no) => no.id === "abc_set_dados_confirmados").length, 1);
assert.equal(segundaPassagem.conexoes.filter((item) => item.de === "abc_set_dados_confirmados").length, 1);

console.log("CORRECAO_FLUXO_24_RG_OK: estados internos, RG e saídas validados");