"use strict";

const assert = require("assert");
const registrar = require("../src/services/fluxo-ia-validacao-documentos.js");
const teste = registrar._test;

for (const entrada of [
  "06657440",
  "06657-440",
  "06657.440",
  "06657 440",
  " 06657   440 ",
  "CEP: 06657 - 440.",
]) {
  assert.strictEqual(teste.extrairCep(entrada), "06657440", `CEP não normalizado: ${entrada}`);
}

for (const entrada of [
  "52998224725",
  "529.982.247-25",
  "529 982 247 25",
  "CPF: 529.982.247-25",
]) {
  assert.strictEqual(teste.extrairCpf(entrada), "52998224725", `CPF não extraído: ${entrada}`);
  assert.strictEqual(teste.cpfValido(entrada), true, `CPF válido recusado: ${entrada}`);
}

for (const entrada of [
  "11111111111",
  "12345678901",
  "52998224724",
  "000.000.000-00",
]) {
  assert.strictEqual(teste.cpfValido(entrada), false, `CPF inválido aceito: ${entrada}`);
}

const no = {
  id: "ia-1",
  tipo: "fluxo_ia",
  dados: { variaveis: [{ nome: "cpf", label: "CPF", tipo: "cpf", obrigatoria: true }] },
};
const sessao = {
  variaveis: {
    "__fluxo_ia_ia-1": JSON.stringify({
      valores_coletados: {},
      historico: [{ role: "assistant", content: JSON.stringify({ mensagem: "Qual é o seu CPF?" }) }],
    }),
  },
};
assert.strictEqual(teste.contextoCpfPendente(sessao, no), true);
assert.strictEqual(teste.somenteDocumentoFormatado("CPF: 529.982.247-25", "52998224725"), true);

async function validarBloqueioAntesDoMotor() {
  let chamadasMotor = 0;
  let mensagemMotor = "";
  let resposta = "";
  const fluxo = { id: 7, workspace_id: "wolf", nos: [no] };
  const ctx = {
    executarFluxo: async (_w, _c, _n, mensagem) => {
      chamadasMotor += 1;
      mensagemMotor = mensagem;
      return "motor";
    },
    buscarSessaoFluxo: async () => ({ id: 1, fluxo_id: 7, no_atual: no.id, variaveis: sessao.variaveis }),
    supabase: {
      from() {
        const query = {
          select() { return query; },
          eq() { return query; },
          async maybeSingle() { return { data: fluxo, error: null }; },
        };
        return query;
      },
    },
  };
  registrar(ctx);

  await ctx.executarFluxo("wolf", 1, "55", "123.456.789-01", async texto => { resposta = texto; }, 7);
  assert.strictEqual(chamadasMotor, 0, "CPF inválido não pode chegar ao motor");
  assert.match(resposta, /CPF não é válido/);

  await ctx.executarFluxo("wolf", 1, "55", "529.982.247-25", async () => {}, 7);
  assert.strictEqual(chamadasMotor, 1);
  assert.strictEqual(mensagemMotor, "52998224725", "CPF válido deve chegar limpo ao motor");
}

validarBloqueioAntesDoMotor()
  .then(() => console.log("FLUXO_IA_VALIDACAO_DOCUMENTOS_OK: máscaras, espaços, CEP, CPF real e bloqueio antes do motor validados"))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
