"use strict";
// Cobre o fallthrough duplo corrigido em fluxo-ia-followups.js: se o envio
// da confirmação de agendamento falhar DEPOIS que a decisão já foi
// persistida no banco, a mensagem do cliente não pode mais ser processada
// de novo pelo motor principal (antes, o catch externo caía direto em
// executarPrincipalControlado, tratando a mesma mensagem duas vezes).
const assert = require("assert");

async function main() {
  const chamadasMotorPrincipal = [];
  const ctx = {
    executarFluxo: async (...args) => { chamadasMotorPrincipal.push(args); return true; },
    extensaoFluxoIAAtiva: async () => true,
    CHAVES_EXTENSOES_FLUXO_IA: { followups: "ext_followups_ativa" },
    buscarSessaoFluxo: async () => ({
      id: "sess1", fluxo_id: 7, no_atual: "no_ia", tipo_input_aguardado: "fluxo_ia", variaveis: {},
    }),
    supabase: {
      from(tabela) {
        if (tabela === "fluxos") {
          return {
            select() { return this; },
            eq() { return this; },
            async maybeSingle() {
              return {
                data: { id: 7, workspace_id: "ws1", nos: [{ id: "no_ia", tipo: "fluxo_ia", dados: { reengajamento_inteligente_ativo: true } }] },
                error: null,
              };
            },
          };
        }
        if (tabela === "fluxo_sessoes") {
          return {
            update() { return this; },
            eq() { return this; },
            then(resolve, reject) { return Promise.resolve({ data: null, error: null }).then(resolve, reject); },
          };
        }
        throw new Error("tabela inesperada no teste: " + tabela);
      },
    },
  };
  require("../src/services/fluxo-ia-followups.js")(ctx);

  const fnEnviarQueFalha = async () => { throw new Error("falha simulada de envio (ex.: WhatsApp fora do ar)"); };

  await assert.doesNotReject(
    ctx.executarFluxo("ws1", 10, "5511999999999", "me chama amanhã às 15h", fnEnviarQueFalha, null, {}),
    "executarFluxoComFollowups não pode rejeitar quando só o envio da confirmação falha"
  );

  assert.strictEqual(
    chamadasMotorPrincipal.length,
    0,
    "a mensagem do cliente foi processada de novo pelo motor principal depois que o agendamento já tinha sido decidido e salvo"
  );

  console.log("FLUXO_IA_FOLLOWUPS_FALLTHROUGH_OK: falha no envio da confirmação não duplica o processamento da mensagem");
}

main().catch((error) => {
  console.error("FLUXO_IA_FOLLOWUPS_FALLTHROUGH_ERRO:", error);
  process.exit(1);
});
