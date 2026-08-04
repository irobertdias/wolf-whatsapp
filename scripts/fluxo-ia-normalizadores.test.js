"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  normalizarDataNascimentoFlexivel,
  campoEhDataNascimento,
  respostaPositivaContextual,
  respostaNegativaContextual,
  perguntaPedeConsentimento,
  ultimaMensagemTemContextoComercial,
  campoEhConsentimento,
} = require("../src/services/fluxo-ia-normalizadores")._test;

assert.strictEqual(normalizarDataNascimentoFlexivel("101098"), "10/10/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("10011998"), "10/01/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("10/01/98"), "10/01/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("10-01-98"), "10/01/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("10.01.98"), "10/01/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("20051978"), "20/05/1978");
assert.strictEqual(normalizarDataNascimentoFlexivel("19980110"), "10/01/1998");
assert.strictEqual(normalizarDataNascimentoFlexivel("31021998"), null);
assert.strictEqual(normalizarDataNascimentoFlexivel("82488428191"), null);
assert.strictEqual(respostaPositivaContextual("confirmo sim"), true);
assert.strictEqual(respostaPositivaContextual("sim, pode continuar"), true);
assert.strictEqual(respostaPositivaContextual("bora"), true);
assert.strictEqual(respostaPositivaContextual("tudo bem, pode continuar"), true);
assert.strictEqual(respostaPositivaContextual("sem problema, vamos em frente"), true);
assert.strictEqual(respostaPositivaContextual("de acordo, pode prosseguir"), true);
assert.strictEqual(respostaPositivaContextual("👍"), true);
assert.strictEqual(respostaNegativaContextual("não quero continuar"), true);
assert.strictEqual(respostaNegativaContextual("tá caro demais"), true);
assert.strictEqual(respostaNegativaContextual("vou pensar"), true);
assert.strictEqual(respostaNegativaContextual("sim, pode continuar"), false);
assert.strictEqual(respostaPositivaContextual("não confirmo"), false);
assert.strictEqual(perguntaPedeConsentimento("Posso seguir com a análise? Responda sim para continuar."), true);
assert.strictEqual(perguntaPedeConsentimento("Você quer continuar com a contratação?"), true);
assert.strictEqual(perguntaPedeConsentimento("Qual é o seu CPF?"), false);
assert.strictEqual(ultimaMensagemTemContextoComercial("Nossa taxa é de 40% sobre o valor recuperado."), true);
assert.strictEqual(ultimaMensagemTemContextoComercial("Qual é o seu CPF?"), false);
assert.strictEqual(campoEhConsentimento({ nome: "consentimento_dados", label: "Consentimento para tratamento dos dados" }), true);
assert.strictEqual(campoEhConsentimento({ nome: "cpf", label: "CPF" }), false);
assert.strictEqual(campoEhDataNascimento({ nome: "nova_data_nascimento", tipo: "data" }), true);
assert.strictEqual(campoEhDataNascimento({ nome: "cep", tipo: "texto" }), false);

const fonte = fs.readFileSync(path.join(__dirname, "../src/services/fluxo-ia-normalizadores.js"), "utf8");
assert.ok(!fonte.includes("if (!extensaoAtiva || process.env.FLUXO_IA_NORMALIZADORES_ENABLED"), "decisao contextual ainda depende da extensao opcional");
assert.match(fonte, /if \(extensaoAtiva\) \{\r?\n\s+const data/, "normalizador de data deixou de ser opcional");
assert.ok(fonte.includes("mensagemTratada = `sim\\n\\n[CONTEXTO INTERNO"), "resposta positiva nao foi canonizada para o nucleo estavel");

console.log("FLUXO_IA_NORMALIZADORES_OK: datas flexiveis e decisoes contextuais positivas, negativas e objecoes validadas");
