"use strict";
const assert = require("assert");
const bridge = require("../src/services/fluxo-ia-multimidia-bridge.js")._test;

const config = { arquivos_salvar_regras: [
  { id: "regra_contracheque", nome: "Contracheque", descricao: "Holerite mensal", variavel: "contracheque_arquivo", obrigatoria: true, multiplos: false },
  { id: "regra_contrato", nome: "Contrato bancário", descricao: "Contrato de empréstimo", variavel: "contrato_bancario_arquivo", obrigatoria: false, multiplos: true },
] };
const regras = bridge.regrasConfiguradas(config);
assert.equal(regras.length, 2);
assert.equal(bridge.localizarRegra(config, "regra_contracheque").variavel, "contracheque_arquivo");
assert.equal(bridge.localizarRegra(config, "nao_existe"), null);
assert.equal(bridge.segmentoSeguro("Contrato Bancário"), "contrato_bancario");

const variaveis = { __fluxo_ia_no_docs: JSON.stringify({ valores_coletados: {} }) };
bridge.atualizarEstadoFluxoIA(variaveis, "no_docs", "contracheque_arquivo_validado");
const estado = JSON.parse(variaveis.__fluxo_ia_no_docs);
assert.equal(estado.valores_coletados.contracheque_arquivo_validado, "SIM");

const anexos = bridge.sanitizarMetadados([{
  url: "/api/documentos-clientes/arquivo?workspaceId=abc&path=abc%2Fdoc.pdf",
  nome: "contracheque.pdf", tipo: "application/pdf", tamanho: 1234,
  enviado_em: "2026-07-31T00:00:00.000Z", privado: true,
  categoria: "Contracheque", regra_id: "regra_contracheque",
}]);
assert.equal(anexos.length, 1);
assert.equal(anexos[0].privado, true);
assert.equal(anexos[0].categoria, "Contracheque");
assert.equal(anexos[0].regra_id, "regra_contracheque");
const regrasRgConfig = { arquivos_salvar_regras: [
  { id: "rg_frente", nome: "RG - Frente", descricao: "Frente do RG/CIN", variavel: "arquivo_rg_frente", obrigatoria: true },
  { id: "rg_verso", nome: "RG - Verso", descricao: "Verso do RG/CIN", variavel: "arquivo_rg_verso", obrigatoria: true },
] };
const regraFrente = bridge.localizarRegra(regrasRgConfig, "rg_frente");
const regraVerso = bridge.localizarRegra(regrasRgConfig, "rg_verso");
assert.equal(bridge.regraEhDocumentoIdentidade(regraFrente), true);
const identidadeCorreta = bridge.validarIdentidadeArquivo(regraFrente, {
  ladoDocumento: "frente",
  dadosExtraidos: { nome: "Maria da Silva", cpf: "01234567890", rg_numero: "1234567" },
}, { nome: "MARIA DA SILVA", cpf: "012.345.678-90", rg_numero: "1234567" });
assert.equal(identidadeCorreta.identidade.cpf, "01234567890");
assert.throws(() => bridge.validarIdentidadeArquivo(regraFrente, {
  ladoDocumento: "frente",
  dadosExtraidos: { nome: "Outra Pessoa", cpf: "99999999999" },
}, { nome: "Maria da Silva", cpf: "01234567890" }), error => error.codigo === "IDENTIDADE_INCOMPATIVEL");
assert.throws(() => bridge.validarIdentidadeArquivo(regraVerso, {
  ladoDocumento: "verso",
  dadosExtraidos: { nome: "Outra Pessoa", cpf: "99999999999" },
}, {
  nome: "Maria da Silva",
  cpf: "01234567890",
  __identidade_documento_arquivo_rg_frente: JSON.stringify(identidadeCorreta.identidade),
}), error => error.codigo === "IDENTIDADE_INCOMPATIVEL");
const flagsRg = {
  arquivo_rg_frente_validado: "SIM",
  arquivo_rg_verso_validado: "SIM",
  __fluxo_ia_no_rg: JSON.stringify({ valores_coletados: {} }),
};
assert.equal(bridge.atualizarValidacaoRgCompleta(regrasRgConfig, flagsRg, "no_rg"), true);
assert.equal(flagsRg.rg_validado, "SIM");
assert.equal(JSON.parse(flagsRg.__fluxo_ia_no_rg).valores_coletados.rg_validado, "SIM");

console.log("FLUXO_IA_DOCUMENTOS_CLIENTES_OK: regras genericas, validacao de identidade e metadados privados validados");
