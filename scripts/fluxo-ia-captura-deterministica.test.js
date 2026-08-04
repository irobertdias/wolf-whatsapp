"use strict";

const assert = require("assert");
const { extrairDadosDeterministicos } = require("../src/services/fluxo-ia-captura-deterministica");

function validar(tipo, valor) {
  const texto = String(valor || "").trim();
  if (tipo === "cep") return texto.replace(/\D/g, "").length === 8;
  if (tipo === "numero") return /^-?\d+(?:[.,]\d+)?$/.test(texto);
  return texto.length >= 2;
}

const normalizar = (tipo, valor) => tipo === "cep" ? String(valor).replace(/\D/g, "") : String(valor).trim();
const extrair = (campos, valoresAtuais, mensagem) => extrairDadosDeterministicos({ campos, valoresAtuais, mensagem, validarValor: validar, normalizarValor: normalizar });

assert.deepStrictEqual(
  extrair([{ nome: "cidade", tipo: "texto", obrigatoria: true }], {}, "São Paulo Capital"),
  { cidade: "São Paulo Capital" }
);
assert.deepStrictEqual(
  extrair([{ nome: "numero_casa", tipo: "numero", obrigatoria: true }], {}, "Número 605"),
  { numero_casa: "605" }
);
assert.deepStrictEqual(
  extrair([{ nome: "numero_ou_complemento", tipo: "texto", obrigatoria: true }], {}, "N:605 Casa4"),
  { numero_ou_complemento: "N:605 Casa4" }
);
assert.deepStrictEqual(
  extrair([
    { nome: "cidade", tipo: "texto", obrigatoria: true },
    { nome: "cep", tipo: "cep", obrigatoria: true },
  ], {}, "Cep 06931570\nRua Indaia\nBairro Jardim cipozinho\nN: 58"),
  { cep: "06931570" }
);
assert.deepStrictEqual(
  extrair([{ nome: "cidade", tipo: "texto", obrigatoria: true }], {}, "Sim"),
  {}
);
assert.deepStrictEqual(
  extrair([{ nome: "cidade", tipo: "texto", obrigatoria: true }], {}, "qual cidade?"),
  {}
);

console.log("FLUXO_IA_CAPTURA_OK: campo unico, numero, complemento, CEP antecipado e controles validados");
