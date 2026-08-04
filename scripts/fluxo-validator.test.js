"use strict";
const assert = require("assert");
const { validateFlowForActivation } = require("../src/shared/fluxo-validator");

const valid = {
  nos: [
    { id:"start", tipo:"inicio" },
    { id:"ai", tipo:"fluxo_ia", dados:{ apiKey:"test", limite_recusas:3, prompt:"Atenda", variaveis:[{nome:"nome"}] } },
    { id:"sale", tipo:"enviar_venda" },
    { id:"human", tipo:"transferir" },
    { id:"cancel", tipo:"finalizar" },
  ],
  conexoes: [
    { de:"start", para:"ai", saidaIndex:0 }, { de:"ai", para:"sale", saidaIndex:0 },
    { de:"ai", para:"human", saidaIndex:1 }, { de:"ai", para:"cancel", saidaIndex:2 },
  ],
};
assert.strictEqual(validateFlowForActivation(valid).ok, true);
const broken = JSON.parse(JSON.stringify(valid));
broken.conexoes = broken.conexoes.filter((edge) => edge.saidaIndex !== 2);
broken.nos.push({ id:"orphan", tipo:"fluxo_ia", dados:{ prompt:"Pós-venda", variaveis:[] } });
const result = validateFlowForActivation(broken);
assert.strictEqual(result.ok, false);
assert.ok(result.errors.some((message) => /Limite de recusas/.test(message)));
assert.ok(result.errors.some((message) => /órfão/.test(message)));

// Variável interna (preenchida por outro bloco do próprio fluxo) não pode
// ser cadastrada como campo a perguntar dentro de um bloco Fluxo por IA —
// mesmo padrão do bug histórico do fluxo 24/abcservicos (rg_validado,
// etapa_atendimento etc. cadastrados como campo coletável).
const comVariavelInterna = {
  nos: [
    { id: "start", tipo: "inicio" },
    { id: "ai", tipo: "fluxo_ia", dados: { apiKey: "test", limite_recusas: 0, prompt: "Atenda", variaveis: [{ nome: "nome" }, { nome: "resultado_final" }] } },
    { id: "set_resultado", tipo: "variavel", dados: { nome: "resultado_final", valor: "OK" } },
    { id: "sale", tipo: "enviar_venda" },
    { id: "human", tipo: "transferir" },
  ],
  conexoes: [
    { de: "start", para: "ai", saidaIndex: 0 },
    { de: "ai", para: "sale", saidaIndex: 0 },
    { de: "ai", para: "human", saidaIndex: 1 },
    { de: "sale", para: "set_resultado", saidaIndex: 0 },
  ],
};
const resultadoVariavelInterna = validateFlowForActivation(comVariavelInterna);
assert.strictEqual(resultadoVariavelInterna.ok, false);
assert.ok(resultadoVariavelInterna.errors.some((message) => /resultado_final/.test(message) && /definida automaticamente/.test(message)));

console.log("FLUXO_VALIDATOR_OK: ativação de fluxo quebrado será bloqueada");
