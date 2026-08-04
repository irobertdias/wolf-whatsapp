"use strict";
const assert = require("assert");
const { corrigirFluxo } = require("./corrigir-variaveis-internas-fluxo-ia.js");

// Fixture minima e autocontida, no padrão do bug histórico do fluxo 24 da
// abcservicos, mas genérica (não depende de id/workspace específicos).
const original = {
  id: 99,
  workspace_id: "qualquer_workspace",
  nos: [
    {
      id: "ia_negociacao",
      tipo: "fluxo_ia",
      dados: {
        variaveis: [
          { nome: "nome_cliente", obrigatoria: true },
          { nome: "resultado_final", obrigatoria: true },
          { nome: "etapa_atendimento", obrigatoria: true },
        ],
      },
    },
    { id: "set_resultado", tipo: "variavel", dados: { nome: "resultado_final", valor: "APTO" } },
    { id: "http_status", tipo: "http_request", dados: { variavel_status: "etapa_atendimento" } },
  ],
  conexoes: [],
};

const resultado = corrigirFluxo(original);
assert.strictEqual(resultado.alterou, true);
assert.strictEqual(resultado.achados.length, 2);

const negociacao = resultado.nos.find((no) => no.id === "ia_negociacao");
const nomes = negociacao.dados.variaveis.map((campo) => campo.nome);
assert.deepStrictEqual(nomes, ["nome_cliente"]);

// Fluxo sem nenhum campo interno reaproveitado não deve ser alterado.
const semProblema = {
  id: 100,
  workspace_id: "qualquer_workspace",
  nos: [
    { id: "ia", tipo: "fluxo_ia", dados: { variaveis: [{ nome: "nome_cliente", obrigatoria: true }] } },
  ],
  conexoes: [],
};
const resultadoOk = corrigirFluxo(semProblema);
assert.strictEqual(resultadoOk.alterou, false);
assert.deepStrictEqual(resultadoOk.nos, semProblema.nos);

console.log("CORRECAO_VARIAVEIS_INTERNAS_FLUXO_IA_OK: campos internos removidos, fluxos saudáveis preservados");
