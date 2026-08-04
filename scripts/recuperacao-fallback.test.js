"use strict";
const assert = require("assert");
(async () => {
  let leiturasLeves = 0;
  let leiturasFallback = 0;
  let leiturasMensagens = 0;
  const agora = Date.now();
  const sessao = {
    tipo: "webjs", status: "conectado",
    client: {
      pupPage: { evaluate: async (_fn, argumento) => { if (typeof argumento === "number") { leiturasLeves++; return leiturasLeves === 1 ? [] : [{ id: "5511999999999@c.us", timestamp: Math.floor(agora / 1000), grupo: false }]; } leiturasMensagens++; return []; } },
      getChats: async () => { leiturasFallback++; throw new Error("getChats nao deveria ser chamado"); },
      getChatById: async () => ({ fetchMessages: async () => [] }),
    },
  };
  const query = {
    select() { return this; }, eq() { return this; }, gte() { return this; }, lte() { return this; },
    order() { return this; }, range: async () => ({ data: [], error: null }),
  };
  const ctx = {
    sessoes: { 25: sessao }, LocalAuth: class {}, supabase: { from: () => Object.create(query) },
    jobsRecuperacao: new Map(), jobAtivoPorCanal: new Map(), filaRecuperacao: [],
    ultimaMensagemAoVivoPorCanal: new Map(), processandoFilaRecuperacao: false,
    formatarNumero: String, normalizarNumero: valor => String(valor || "").replace(/\D/g, ""),
    sessaoWebjsSalva: () => true, limparLocksSessaoWebjs: () => {}, distribuirViaRoleta: async () => null,
    getConfigCanal: async () => null, criarSessaoWebjs: () => null, atualizarStatusCanal: async () => null,
  };
  require("../src/services/recuperacao")(ctx);
  const job = { canalId: 25, workspaceId: "abccompany", fila: "VENDAS MT", inicioMs: agora - 86400000, fimMs: agora + 1000, inicio: new Date(agora - 86400000).toISOString(), fim: new Date(agora + 1000).toISOString(), avisos: [] };
  await ctx.processarJobRecuperacao(job);
  assert.strictEqual(leiturasLeves, 2);
  assert.strictEqual(leiturasFallback, 0);
  assert.strictEqual(leiturasMensagens, 1);
  assert.strictEqual(job.totalConversas, 1);
  assert.strictEqual(job.status, "concluido");
  console.log("RECUPERACAO_RETRY_OK: segunda leitura encontra conversa sem chamar getChats");
})().catch(error => { console.error(error); process.exit(1); });
