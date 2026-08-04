"use strict";

const assert = require("assert");
const crypto = require("crypto");
const { PDFDocument } = require("pdf-lib");
const assinaturaWolf = require("../src/services/assinatura-wolf.js");

async function criarPdfOriginal() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595.28, 841.89]);
  page.drawText("CONTRATO DE TESTE", { x: 54, y: 780, size: 16 });
  return Buffer.from(await pdf.save());
}

async function pngAssinatura() {
  return Buffer.from(
    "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",
    "base64"
  );
}

async function main() {
  process.env.WOLF_SIGNATURE_SECRET = "teste-assinatura-wolf-segredo-com-mais-32-caracteres";
  assert.equal(assinaturaWolf._test.numeroLimpo("+55 (62) 99999-9999"), "5562999999999");
  assert.equal(assinaturaWolf._test.validarTokenFormato("a".repeat(43)), true);
  assert.equal(assinaturaWolf._test.validarTokenFormato("../segredo"), false);
  assert.equal(
    assinaturaWolf._test.substituirVariaveis("Olá {{nome}}", { nome: "Duda" }),
    "Olá Duda"
  );
  const data = `data:image/png;base64,${(await pngAssinatura()).toString("base64")}`;
  assert.ok(assinaturaWolf._test.parseDataUrl(data, ["image/png"]).buffer.length > 0);
  assert.throws(() => assinaturaWolf._test.parseDataUrl("data:text/html;base64,PGgxPg==", ["image/png"]));

  const original = await criarPdfOriginal();
  const assinatura = await pngAssinatura();
  const selfie = Buffer.from("selfie-de-teste");
  const ctx = { crypto };
  const row = {
    id: "11111111-1111-4111-8111-111111111111",
    nome_signatario: "Cliente Teste",
    cpf_ultimos4: "1234",
    contrato_nome: "contrato.pdf",
    contrato_hash_original: assinaturaWolf._test.hash(crypto, original),
  };
  const resultado = await assinaturaWolf._test.gerarPdfAssinado(
    ctx,
    row,
    original,
    assinatura,
    selfie,
    {
      ip: "127.0.0.1",
      userAgent: "teste",
      latitude: -16.67,
      longitude: -49.25,
      precisao: 10,
    }
  );
  if (process.env.WOLF_SIGNATURE_TEST_OUTPUT) require("fs").writeFileSync(process.env.WOLF_SIGNATURE_TEST_OUTPUT, resultado.bytes);
  assert.ok(resultado.bytes.length > original.length);
  assert.equal(resultado.assinaturaHash.length, 64);
  assert.equal(resultado.selfieHash.length, 64);
  assert.equal(resultado.auditoriaHmac.length, 64);
  const final = await PDFDocument.load(resultado.bytes);
  assert.equal(final.getPageCount(), 3);

  console.log("ASSINATURA_WOLF_OK: token, imagens, PDF legível, hashes e auditoria validados");
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
