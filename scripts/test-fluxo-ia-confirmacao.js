"use strict";

const {
  deveLiberarConfirmacaoFluxoIA,
} = require("../src/services/fluxo-ia-confirmacao");
const {
  intencaoCorrecaoConfirmacao,
  mensagemConfirmacaoNatural,
} = require("../src/services/fluxo-ia-fila")._test;

function assert(condicao, mensagem) {
  if (!condicao) throw new Error(mensagem);
}

const campos = [
  { nome: "nome", tipo: "texto", obrigatoria: true },
  { nome: "cpf", tipo: "cpf", obrigatoria: true },
];

function validarValor(tipo, valor) {
  const texto = String(valor || "").trim();
  if (tipo === "cpf") return texto.replace(/\D/g, "").length === 11;
  return texto.length >= 2;
}

function clienteConfirmou(texto) {
  return /^(sim|correto|esta certo|está certo)$/i.test(String(texto || "").trim());
}

const base = {
  campos,
  variaveis: {},
  validarValor,
  clienteConfirmou,
};

assert(
  deveLiberarConfirmacaoFluxoIA({
    ...base,
    entrada: "Sim",
    estado: {
      confirmacao_pendente: true,
      valores_coletados: { nome: "Maria Silva", cpf: "12345678901" },
    },
  }),
  "confirmacao persistente nao liberou o proximo bloco"
);

assert(
  deveLiberarConfirmacaoFluxoIA({
    ...base,
    entrada: "Correto",
    estado: {
      valores_coletados: { nome: "Maria Silva", cpf: "12345678901" },
    },
  }),
  "sessao antiga completa nao foi recuperada"
);

assert(
  !deveLiberarConfirmacaoFluxoIA({
    ...base,
    entrada: "Sim",
    estado: {
      confirmacao_pendente: true,
      valores_coletados: { nome: "Maria Silva" },
    },
  }),
  "confirmacao com campo obrigatorio ausente foi aceita"
);

assert(
  !deveLiberarConfirmacaoFluxoIA({
    ...base,
    entrada: "Nao",
    estado: {
      confirmacao_pendente: true,
      valores_coletados: { nome: "Maria Silva", cpf: "12345678901" },
    },
  }),
  "resposta negativa foi tratada como confirmacao"
);

assert(
  intencaoCorrecaoConfirmacao("contracheque", "Você olhou todos os descontos?") === "reanalisar_bancos",
  "pedido natural para conferir todos os descontos nao acionou reanalise"
);
assert(
  intencaoCorrecaoConfirmacao("contracheque", "Tenho Santander também, analisa direito o contracheque") === "reanalisar_bancos",
  "banco omitido informado pelo cliente nao acionou reanalise"
);

const resumoContratoSeguro = [
  "Confira os dados:",
  "- Banco do contrato analisado: Escritórios - Setor Público",
  "- Seguro prestamista identificado: SIM",
  "- Possibilidade de cancelamento: SIM",
  "- Valor total do seguro: 325,05",
  "- Valor estimado para resgate: 0",
  "Está tudo certo?",
].join("\n");
const mensagemContratoSeguro = mensagemConfirmacaoNatural("contrato", resumoContratoSeguro);
assert(mensagemContratoSeguro.includes("R$ 325,05"), "valor explicito do seguro nao foi apresentado");
assert(!mensagemContratoSeguro.includes("R$ 0,00"), "valor de resgate zero foi apresentado indevidamente");
assert(!mensagemContratoSeguro.includes("do Escritórios"), "produto foi tratado incorretamente como banco");
console.log("FLUXO_IA_CONFIRMACAO_OK: confirmacao positiva persistente libera Enviar Venda");
