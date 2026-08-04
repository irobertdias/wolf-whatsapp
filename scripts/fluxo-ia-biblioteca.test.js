"use strict";

const assert = require("assert");
const biblioteca = require("../src/services/fluxo-ia-biblioteca.js")._test;

function material(id, titulo, palavras, extras = {}) {
  return {
    id,
    ativo: true,
    tipo: "video",
    titulo,
    descricao: "Use somente quando a duvida do cliente corresponder a este tutorial.",
    palavras_chave: palavras,
    url: "https://cdn.wolfgyn.com.br/" + id + ".mp4",
    ...extras,
  };
}

function main() {
  assert.equal(biblioteca.pareceDuvida("Como encontro meu contrato no aplicativo?"), true);
  assert.equal(biblioteca.pareceDuvida("CAIXA"), false);
  assert.equal(biblioteca.pareceDuvida("[img:arquivo.jpg]"), false);

  assert.ok(biblioteca.urlPublicaSegura("https://cdn.wolfgyn.com.br/video.mp4"));
  assert.equal(biblioteca.urlPublicaSegura("http://cdn.wolfgyn.com.br/video.mp4"), null);
  assert.equal(biblioteca.urlPublicaSegura("https://localhost/video.mp4"), null);
  assert.equal(biblioteca.urlPublicaSegura("https://192.168.0.10/video.mp4"), null);
  assert.equal(biblioteca.urlPublicaSegura("https://172.20.0.2/video.mp4"), null);

  const nos = [
    {
      id: "biblioteca_1",
      tipo: "biblioteca_ia",
      dados: {
        ativo: true,
        ia_alvo_id: "ia_1",
        confianca_minima: 0.75,
        reenvio_minutos: 30,
        materiais: [
          material("caixa", "Contrato da Caixa", "caixa, contrato caixa, aplicativo caixa"),
          material("santander", "Contrato do Santander", "santander, contrato santander"),
          material("inativo", "Material inativo", "inativo", { ativo: false }),
        ],
      },
    },
    {
      id: "biblioteca_outro_bloco",
      tipo: "biblioteca_ia",
      dados: {
        ativo: true,
        ia_alvo_id: "ia_2",
        materiais: [material("bb", "Contrato do Banco do Brasil", "banco brasil, bb")],
      },
    },
  ];

  const materiais = biblioteca.materiaisConfigurados(nos, "ia_1");
  assert.equal(materiais.length, 2);
  assert.equal(materiais[0].id, "biblioteca_1:caixa");

  const escolha = biblioteca.escolherPorPalavras(
    "Como eu baixo o contrato no aplicativo da Caixa?",
    materiais
  );
  assert.equal(escolha.material.materialId, "caixa");
  assert.equal(escolha.origem, "palavras");

  const semEscolha = biblioteca.escolherPorPalavras("Pode me ajudar?", materiais);
  assert.equal(semEscolha, null);

  const estado = biblioteca.estadoBiblioteca({
    enviados: { "biblioteca_1:caixa": 1000 },
  });
  assert.equal(biblioteca.podeReenviar(materiais[0], estado, 1000 + 29 * 60000), false);
  assert.equal(biblioteca.podeReenviar(materiais[0], estado, 1000 + 30 * 60000), true);

  const contexto = biblioteca.contextoSeguro({
    nome: "Robert",
    __interno: "nao expor",
    arquivo: { url: "privada" },
  });
  assert.deepEqual(contexto, { nome: "Robert" });

  console.log("FLUXO_IA_BIBLIOTECA_OK: selecao, escopo, cooldown e URLs seguras validados");
}

main();
