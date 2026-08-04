"use strict";

const assert = require("assert");

(async () => {
  const ctx = {
    CHAVES_EXTENSOES_FLUXO_IA: { fila: "ext_fila_ativa" },
    extensaoFluxoIAAtiva: async () => true,
  };
  require("../src/shared/identidade-cliente.js")(ctx);

  assert.strictEqual(ctx.normalizarNumeroCliente("+55 (62) 98151-9991"), "5562981519991");
  assert(ctx.variantesNumeroCliente("62981519991").includes("5562981519991"));
  assert(ctx.variantesNumeroCliente("+55 62 98151-9991").includes("+5562981519991"));

  let ativos = 0;
  let maximo = 0;
  const ordem = [];
  ctx.executarFluxo = async (_workspaceId, _canalId, _numero, mensagem) => {
    ativos += 1;
    maximo = Math.max(maximo, ativos);
    await new Promise((resolve) => setTimeout(resolve, mensagem === "a" ? 25 : 1));
    ordem.push(mensagem);
    ativos -= 1;
    return true;
  };

  require("../src/services/fluxo-ia-fila.js")(ctx);
  await Promise.all([
    ctx.executarFluxo("abccompany", 97, "+55 (62) 98151-9991", "a"),
    ctx.executarFluxo("abccompany", 97, "5562981519991", "b"),
  ]);

  assert.strictEqual(maximo, 1, "duas mensagens do mesmo cliente executaram em paralelo");
  assert.deepStrictEqual(ordem, ["a", "b"], "a ordem das mensagens do cliente foi alterada");
  console.log("IDENTIDADE_FILA_OK: telefone canonico e execucao serial validados");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});