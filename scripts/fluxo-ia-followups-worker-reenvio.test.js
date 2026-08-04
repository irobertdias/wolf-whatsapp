"use strict";
// Cobre o reenvio duplicado corrigido em fluxo-ia-followups-worker.js: se o
// envio da mensagem foi confirmado mas só o registro no histórico falhar
// depois, o estado do agendamento não pode mais ser revertido — isso fazia
// o próximo ciclo do worker (30s depois) reenviar a mesma mensagem que o
// cliente já tinha recebido.
const assert = require("assert");

function criarSupabaseFake(sessaoInicial) {
  const sessoes = new Map([[sessaoInicial.id, { ...sessaoInicial }]]);
  const updatesRecebidos = [];

  class QueryFluxoSessoes {
    constructor() { this.filtros = []; this.payload = null; this.querSelect = false; }
    update(payload) { this.payload = payload; return this; }
    eq(campo, valor) { this.filtros.push([campo, valor]); return this; }
    select() { this.querSelect = true; return this; }
    async maybeSingle() {
      const id = this.filtros.find((f) => f[0] === "id")?.[1];
      const linha = sessoes.get(id);
      if (!linha) return { data: null, error: null };
      const bateTodosFiltros = this.filtros.every(([campo, valor]) => String(linha[campo]) === String(valor));
      if (!bateTodosFiltros) return { data: null, error: null };
      updatesRecebidos.push(JSON.parse(JSON.stringify(this.payload)));
      sessoes.set(id, { ...linha, ...this.payload });
      return { data: { id }, error: null };
    }
    then(resolve, reject) {
      // updates sem .select().maybeSingle() encadeado (o catch de erro antigo)
      const id = this.filtros.find((f) => f[0] === "id")?.[1];
      const linha = sessoes.get(id);
      if (linha) {
        updatesRecebidos.push(JSON.parse(JSON.stringify(this.payload)));
        sessoes.set(id, { ...linha, ...this.payload });
      }
      return Promise.resolve({ data: null, error: null }).then(resolve, reject);
    }
  }

  class QueryAtendimentos {
    select() { return this; }
    eq() { return this; }
    in() { return this; }
    order() { return this; }
    limit() { return this; }
    async maybeSingle() { return { data: null, error: null }; }
  }

  return {
    _sessoes: sessoes,
    _updatesRecebidos: updatesRecebidos,
    from(tabela) {
      if (tabela === "fluxo_sessoes") return new QueryFluxoSessoes();
      if (tabela === "atendimentos") return new QueryAtendimentos();
      throw new Error("tabela inesperada no teste: " + tabela);
    },
  };
}

async function main() {
  const agora = Date.now();
  const sessaoInicial = {
    id: "sess1",
    workspace_id: "ws1",
    canal_id: 10,
    fluxo_id: 99,
    numero: "5511999999999",
    no_atual: "no_ia",
    status: "ativo",
    aguardando_input: true,
    variaveis: {
      __wolf_followups_v1: {
        aguardandoRespostaCliente: true,
        lembretesEnviados: 0,
        ultimoLembreteEm: new Date(agora - 5 * 60000).toISOString(),
      },
    },
    updated_at: new Date(agora - 5 * 60000).toISOString(),
    created_at: new Date(agora - 10 * 60000).toISOString(),
  };
  const supabase = criarSupabaseFake(sessaoInicial);

  let chamadasSalvarMensagem = 0;
  const ctx = {
    supabase,
    sessoes: {},
    FOLLOWUPS_IA_STATE_KEY: "__wolf_followups_v1",
    getConfigCanal: async () => ({ workspaceId: "ws1", modo: "fluxo", fluxoId: 99, tipo: "waba", fila: null }),
    enviarMensagemWaba: async () => ({ messages: [{ id: "wamid-1" }] }),
    enviarTextoWebjs: async () => ({ success: true }),
    substituirVariaveis: (txt) => txt,
    verificarBloqueioManualBot: async () => ({ bloqueado: false }),
    criarErroBotBloqueado: () => new Error("bloqueado"),
    salvarMensagem: async () => {
      chamadasSalvarMensagem += 1;
      throw new Error("falha simulada ao gravar histórico (ex.: timeout do banco)");
    },
  };
  require("../src/jobs/fluxo-ia-followups-worker.js")(ctx);

  const fluxo = {
    nos: [{
      id: "no_ia",
      tipo: "fluxo_ia",
      dados: {
        reengajamento_ativo: true,
        reengajamento_lembretes: [{ minutos: 1, mensagem: "Oi {{nome}}, ainda por aí?" }],
      },
    }],
  };

  await assert.doesNotReject(
    ctx.processarFollowupFluxoIA(sessaoInicial, fluxo),
    "processar() não pode rejeitar quando só o registro do histórico falha após o envio já ter sido confirmado"
  );

  assert.strictEqual(chamadasSalvarMensagem, 1, "salvarMensagem deveria ter sido chamado (e falhado) exatamente uma vez");

  const sessaoFinal = supabase._sessoes.get("sess1");
  const estadoFinal = sessaoFinal.variaveis.__wolf_followups_v1;
  assert.strictEqual(estadoFinal.lembretesEnviados, 1, "contador de lembretes foi revertido — o próximo ciclo reenviaria a mesma mensagem já entregue");

  console.log("FLUXO_IA_FOLLOWUPS_WORKER_REENVIO_OK: falha pós-envio não reverte o estado nem duplica o lembrete");
}

main().catch((error) => {
  console.error("FLUXO_IA_FOLLOWUPS_WORKER_REENVIO_ERRO:", error);
  process.exit(1);
});
