"use strict";

const assert = require("assert");
const {
  variantesNumero,
  sessaoAguardando,
  sessaoConcluida,
  escolherSessaoAguardando,
  escolherSessaoCompativel,
} = require("../src/services/fluxo-crm-continuacao")._test;

assert.deepStrictEqual(
  variantesNumero("+55 (62) 8208-4316"),
  ["+55 (62) 8208-4316", "556282084316", "+556282084316"]
);

const esperando = { id: 1, status: "ativo", aguardando_input: true, no_atual: "ia-pos-venda" };
const avisoConcluido = { id: 2, status: "ativo", aguardando_input: false, no_atual: null };
const finalizada = { id: 3, status: "finalizado", aguardando_input: true, no_atual: "antigo" };

assert.strictEqual(sessaoAguardando(esperando), true);
assert.strictEqual(sessaoAguardando(avisoConcluido), false);
assert.strictEqual(sessaoConcluida(avisoConcluido), true);
assert.strictEqual(sessaoConcluida(esperando), false);
assert.strictEqual(escolherSessaoAguardando([avisoConcluido, finalizada, esperando]), esperando);
assert.strictEqual(escolherSessaoCompativel(avisoConcluido, [avisoConcluido, esperando]), esperando);
assert.strictEqual(escolherSessaoCompativel(esperando, [avisoConcluido]), esperando);

console.log("FLUXO_CRM_CONTINUACAO_OK: sessão aguardando preservada e números equivalentes reconhecidos");
