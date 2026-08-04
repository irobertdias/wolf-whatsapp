"use strict";

const assert = require("assert");
const crypto = require("crypto");

process.env.WOLF_SIGNATURE_SECRET ||= "teste-envelope-wolf-0123456789-abcdef-0123456789";

const teste = require("../src/services/assinatura-wolf-envelopes.js")._test;

const ctx = { crypto };
const token = crypto.randomBytes(32).toString("base64url");
const protegido = teste.cifrarToken(ctx, token);

assert.notStrictEqual(protegido, token, "o token do participante não pode ser armazenado em texto aberto");
assert.strictEqual(teste.decifrarToken(ctx, protegido), token, "o token protegido precisa ser recuperável para ativar o cliente");

const participantes = teste.dadosPublicos([
  { papel: "empresa", ordem: 1, nome: "Representante", status: "concluida", assinatura_em: "2026-07-31T00:00:00Z", token_hash: "segredo" },
  { papel: "cliente", ordem: 2, nome: "Cliente", status: "pendente", assinatura_em: null, token_hash: "segredo" },
]);
assert.deepStrictEqual(participantes.map(item => item.papel), ["empresa", "cliente"]);
assert.strictEqual(participantes[0].token_hash, undefined, "metadados públicos não podem expor o token");

assert.throws(
  () => teste.validarDisponibilidade({
    sessao: { status: "pendente", expira_em: new Date(Date.now() + 60000).toISOString() },
    signatario: { status: "aguardando" },
  }),
  /participante anterior/
);
assert.doesNotThrow(() => teste.validarDisponibilidade({
  sessao: { status: "pendente", expira_em: new Date(Date.now() + 60000).toISOString() },
  signatario: { status: "pendente" },
}));

console.log("ASSINATURA_WOLF_ENVELOPES_OK: ordem empresa-cliente, proteção de tokens e bloqueio sequencial validados");
