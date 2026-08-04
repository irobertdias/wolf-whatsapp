"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { interpretarAgendamento, calcularDisparo, pedidoExplicitoDeRetorno, reengajamentoInteligenteAtivo } = require("../src/services/fluxo-ia-followups")._test;
const { atendimentoEstaEncerrado, atendimentoEncerraSessao, canalValidoParaSessao } = require("../src/jobs/fluxo-ia-followups-worker")._test;
const agora = new Date("2026-07-20T03:00:00.000Z");
assert.strictEqual(pedidoExplicitoDeRetorno("pode me chamar amanhã?"), true);
assert.strictEqual(pedidoExplicitoDeRetorno("a instalação pode ser amanhã"), false);
assert.strictEqual(interpretarAgendamento("pode me chamar amanhã?", {}, agora, {}).tipo, "perguntar_horario");
assert.strictEqual(interpretarAgendamento("às 8h", { aguardandoHorario: true, dataPretendida: { year: 2026, month: 7, day: 21 } }, agora, {}).quando.toISOString(), "2026-07-21T11:00:00.000Z");
const relativo15 = interpretarAgendamento("me chama daqui 15 minutos", {}, agora, {});
assert.strictEqual(relativo15.quando.toISOString(), "2026-07-20T03:15:00.000Z");
assert.strictEqual(relativo15.relativo, true);
const relativo3 = interpretarAgendamento("me chama daqui 3 minutos", {}, agora, {});
assert.strictEqual(relativo3.quando.toISOString(), "2026-07-20T03:03:00.000Z");
assert.strictEqual(
  calcularDisparo(relativo3, { reengajamento_inteligente_antecedencia_minutos: 10 }, agora.getTime()).toISOString(),
  "2026-07-20T03:03:00.000Z"
);
const absoluto8h = interpretarAgendamento("as 8h", { aguardandoHorario: true, dataPretendida: { year: 2026, month: 7, day: 21 } }, agora, {});
assert.strictEqual(
  calcularDisparo(absoluto8h, { reengajamento_inteligente_antecedencia_minutos: 10 }, agora.getTime()).toISOString(),
  "2026-07-21T10:50:00.000Z"
);
assert.strictEqual(pedidoExplicitoDeRetorno("Agora vou dar uma saída. Me chama daqui 7 minutos poe favor"), true);
assert.strictEqual(interpretarAgendamento("Agora vou dar uma saída. Me chama daqui 7 minutos poe favor", {}, agora, {}).quando.toISOString(), "2026-07-20T03:07:00.000Z");
assert.strictEqual(pedidoExplicitoDeRetorno("Tem como vc me chamar daqui 7 minutos?"), true);
assert.strictEqual(interpretarAgendamento("Tem como vc me chamar daqui 7 minutos?", {}, agora, {}).quando.toISOString(), "2026-07-20T03:07:00.000Z");
assert.strictEqual(interpretarAgendamento("Vc pode me chamar daqui a 8 minutos?", {}, agora, {}).quando.toISOString(), "2026-07-20T03:08:00.000Z");
assert.strictEqual(interpretarAgendamento("Não, eu quero que me chame hoje agorinha daqui 8 minutos", { agendadoPara: "2026-07-22T11:00:00.000Z" }, agora, {}).quando.toISOString(), "2026-07-20T03:08:00.000Z");
assert.strictEqual(interpretarAgendamento("vamos continuar agora", { aguardandoHorario: true }, agora, {}).tipo, "cancelar");
assert.strictEqual(pedidoExplicitoDeRetorno("Ta logo logo eu te mando mensagem"), true);
assert.strictEqual(interpretarAgendamento("Ta logo logo eu te mando mensagem", {}, agora, {}).tipo, "perguntar_horario");
assert.strictEqual(pedidoExplicitoDeRetorno("eu te mando mensagem mais tarde"), true);
assert.strictEqual(interpretarAgendamento("eu te mando mensagem mais tarde", {}, agora, {}).tipo, "perguntar_horario");
assert.strictEqual(interpretarAgendamento("meu vencimento pode ser dia 10", {}, agora, {}), null);
assert.strictEqual(reengajamentoInteligenteAtivo({}), true);
assert.strictEqual(reengajamentoInteligenteAtivo({ reengajamento_inteligente_ativo: true }), true);
assert.strictEqual(reengajamentoInteligenteAtivo({ reengajamento_inteligente_ativo: false }), false);
assert.strictEqual(atendimentoEstaEncerrado("resolvido"), true);
assert.strictEqual(atendimentoEstaEncerrado("FINALIZADO"), true);
assert.strictEqual(atendimentoEstaEncerrado("encerrado"), true);
assert.strictEqual(atendimentoEstaEncerrado("aberto"), false);
const agoraWorker = new Date("2026-07-31T12:00:00.000Z").getTime();
const sessaoAtual = { created_at: "2026-07-31T10:00:00.000Z" };
assert.strictEqual(atendimentoEncerraSessao({ status: "resolvido", updated_at: "2026-07-31T11:00:00.000Z" }, sessaoAtual, agoraWorker), true);
assert.strictEqual(atendimentoEncerraSessao({ status: "resolvido", updated_at: "2026-07-30T11:00:00.000Z" }, sessaoAtual, agoraWorker), false);
assert.strictEqual(atendimentoEncerraSessao({ status: "resolvido", updated_at: "2026-07-30T11:00:00.000Z", bloqueado_ate: "2026-08-01T12:00:00.000Z" }, sessaoAtual, agoraWorker), true);
assert.strictEqual(atendimentoEncerraSessao({ status: "aberto", updated_at: "2026-07-31T11:00:00.000Z" }, sessaoAtual, agoraWorker), false);
const sessaoCanal = { workspace_id: "abccompany", canal_id: 97, fluxo_id: 10 };
assert.deepStrictEqual(canalValidoParaSessao(null, sessaoCanal), { valido: false, motivo: "canal_inexistente" });
assert.deepStrictEqual(canalValidoParaSessao({ workspaceId: "abccompany", modo: "fluxo", fluxoId: 10 }, sessaoCanal), { valido: true, motivo: null });
assert.strictEqual(canalValidoParaSessao({ workspaceId: "abccompany", modo: "none", fluxoId: 10 }, sessaoCanal).valido, false);
assert.strictEqual(canalValidoParaSessao({ workspaceId: "abccompany", modo: "fluxo", fluxoId: 11 }, sessaoCanal).valido, false);
const workerSource = fs.readFileSync(path.resolve(__dirname, "..", "src", "jobs", "fluxo-ia-followups-worker.js"), "utf8");
assert.ok(workerSource.includes("cancelarSeAtendimentoEncerrado"), "worker não cancela follow-up de atendimento encerrado");
assert.ok(workerSource.includes('motivoCancelamento: "atendimento_encerrado"'), "worker não registra o motivo do cancelamento");const indexSource = fs.readFileSync(path.resolve(__dirname, "..", "index.js"), "utf8");
assert.ok(indexSource.includes('require("./src/services/fluxo-ia-followups.js")(ctx);'), "index.js não carrega o interpretador de agendamento");
assert.ok(indexSource.includes('require("./src/jobs/fluxo-ia-followups-worker.js")(ctx);'), "index.js não carrega o worker de agendamento");
console.log("FLUXO_IA_FOLLOWUPS_OK: agenda explícita, horário pendente, relativo e não-interferência validados");
