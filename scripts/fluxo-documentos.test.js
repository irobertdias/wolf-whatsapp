"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const carregar = require("../src/services/fluxo-documentos");
const { substituirVariaveis, variaveisAusentes, proximoNoId, extrairJson } = carregar._test;

async function main() {
  assert.equal(substituirVariaveis("Olá {{ nome }}", { nome: "Ana" }), "Olá Ana");
  assert.deepEqual(variaveisAusentes("{{nome}} {{cpf}} {{nome}}", { nome: "Ana" }), ["cpf"]);
  assert.equal(proximoNoId({ conexoes: [{ de: "a", saidaIndex: 1, para: "b" }] }, "a", 1), "b");
  assert.deepEqual(extrairJson("```json\n{\"assinado\":true}\n```"), { assinado: true });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wolf-documentos-"));
  const enviados = [];
  const salvos = [];
  const ctx = {
    fs,
    path,
    AUDIOS_DIR: tmp,
    validarCanalDoWorkspace: async () => ({ ok: true }),
    sessoes: {
      7: {
        tipo: "webjs",
        status: "conectado",
        client: {
          sendMessage: async (destino, media, opts) => {
            enviados.push({ destino, media, opts });
            return { id: { _serialized: "msg-1" } };
          },
        },
      },
    },
    MessageMedia: { fromFilePath: caminho => ({ caminho }) },
    salvarMensagem: async (...args) => salvos.push(args),
  };
  carregar(ctx);
  const processarDocumento = ctx.processadoresNoExtensoes.get("gerar_documento");
  assert.equal(typeof processarDocumento, "function");
  const variaveis = { nome: "Ana Silva", cpf: "12345678901", numero: "5511999999999" };
  const resultado = await processarDocumento({
    fluxo: { conexoes: [{ de: "doc", saidaIndex: 0, para: "assinatura" }] },
    no: {
      id: "doc",
      tipo: "gerar_documento",
      dados: {
        titulo: "Contrato de teste",
        nome_arquivo: "contrato_{{numero}}.pdf",
        modelo: "Cliente {{nome}}, CPF {{cpf}}.",
        legenda: "Assine e devolva.",
      },
    },
    variaveis,
    mensagemCliente: "",
    processarInput: false,
    fnEnviar: async () => {},
    runtime: { workspaceId: "teste", canalId: 7, numero: variaveis.numero },
  });

  assert.equal(resultado.proximoNoId, "assinatura");
  assert.equal(variaveis.contrato_enviado, "sim");
  assert.equal(enviados.length, 1);
  assert.equal(salvos.length, 1);
  const pdf = fs.readFileSync(path.join(tmp, variaveis.contrato_arquivo));
  assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
  fs.writeFileSync(path.join(tmp, "assinado.png"), Buffer.from("imagem-assinada"));
  let respostaAssinatura = {
    assinado: true,
    confianca: 0.93,
    signatario_identificado: "Ana Silva",
    tipo_assinatura: "manuscrita",
    evidencias: ["assinatura visível na área indicada"],
    paginas_assinadas: [1],
    alertas: [],
  };
  ctx.criarClienteDocumentos = () => ({
    responses: { create: async () => ({ output_text: JSON.stringify(respostaAssinatura) }) },
  });
  const validarAssinatura = ctx.processadoresNoExtensoes.get("validar_assinatura");
  const fluxoAssinatura = { conexoes: [
    { de: "sig", saidaIndex: 0, para: "venda" },
    { de: "sig", saidaIndex: 1, para: "corrigir" },
    { de: "sig", saidaIndex: 2, para: "humano" },
  ] };
  const mensagens = [];
  const assinaturaOk = await validarAssinatura({
    fluxo: fluxoAssinatura,
    no: { id: "sig", tipo: "validar_assinatura", dados: { apiKey: "teste", confianca_minima: 0.8 } },
    variaveis,
    mensagemCliente: "[img:assinado.png]",
    processarInput: true,
    fnEnviar: async mensagem => mensagens.push(mensagem),
    runtime: { workspaceId: "teste", canalId: 7, numero: variaveis.numero },
  });
  assert.equal(assinaturaOk.proximoNoId, "venda");
  assert.equal(variaveis.assinatura_confirmada, "sim");
  assert.equal(variaveis.assinatura_tipo, "manuscrita");

  respostaAssinatura = { assinado: true, confianca: 0.55, tipo_assinatura: "incerta", evidencias: [] };
  const assinaturaIncerta = await validarAssinatura({
    fluxo: fluxoAssinatura,
    no: { id: "sig", tipo: "validar_assinatura", dados: { apiKey: "teste", confianca_minima: 0.8 } },
    variaveis,
    mensagemCliente: "[img:assinado.png]",
    processarInput: true,
    fnEnviar: async mensagem => mensagens.push(mensagem),
    runtime: { workspaceId: "teste", canalId: 7, numero: variaveis.numero },
  });
  assert.equal(assinaturaIncerta.proximoNoId, "corrigir");
  assert.equal(variaveis.assinatura_confirmada, "nao");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("FLUXO_DOCUMENTOS_OK: PDF, envio, persistencia e saidas validados");
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
