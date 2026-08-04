"use strict";
const assert = require("assert");
const { decisaoDoCliente } = require("../src/services/fluxo-ia-retomada")._test;

// Em uma conversa normal, respostas curtas pertencem ao fluxo ativo.
assert.strictEqual(decisaoDoCliente("1"), null);
assert.strictEqual(decisaoDoCliente("2"), null);
assert.strictEqual(decisaoDoCliente("sim"), null);
assert.strictEqual(decisaoDoCliente("não"), null);
assert.strictEqual(decisaoDoCliente("opção 2"), null);

// Só depois da pergunta explícita de retomada esses valores escolhem uma opção.
assert.strictEqual(decisaoDoCliente("1", true), "continuar");
assert.strictEqual(decisaoDoCliente("2", true), "novo");
assert.strictEqual(decisaoDoCliente("sim", true), "novo");
assert.strictEqual(decisaoDoCliente("não", true), "continuar");
assert.strictEqual(decisaoDoCliente("opção 2", true), "novo");

// Intenções textuais explícitas continuam funcionando sem depender de números.
assert.strictEqual(decisaoDoCliente("quero continuar de onde parei"), "continuar");
assert.strictEqual(decisaoDoCliente("é para trocar o CPF reprovado"), "continuar");
assert.strictEqual(decisaoDoCliente("quero iniciar um novo cadastro"), "novo");
assert.strictEqual(decisaoDoCliente("quero saber os planos"), null);

console.log("FLUXO_IA_RETOMADA_OK: opções do fluxo preservadas e escolha de novo cadastro isolada");

// ─────────────────────────────────────────────────────────────────────────
// Cobertura comportamental: sessão finalizada não pode continuar aparecendo
// como "recuperável". Antes da correção, limparParaNovoCadastro/reativarSessao
// finalizavam outras sessões sem zerar aguardando_input/no_atual, e uma
// visita futura do cliente revivia a sessão que ele já tinha abandonado.
// ─────────────────────────────────────────────────────────────────────────
class QuerySessoes {
  constructor(store) { this.store = store; this.filtros = []; this.acao = "select"; this.payload = null; this.idsAlvo = null; }
  select() { return this; }
  eq(campo, valor) { this.filtros.push([campo, valor]); return this; }
  in(campo, valores) { if (campo === "id") this.idsAlvo = valores; else this.filtros.push(["__in_" + campo, valores]); return this; }
  or() { return this; }
  order() { return this; }
  limit() { return this; }
  update(payload) { this.acao = "update"; this.payload = payload; return this; }
  _bate(row) {
    return this.filtros.every(([campo, valor]) => campo.startsWith("__in_")
      ? valor.map(String).includes(String(row[campo.slice(5)]))
      : String(row[campo]) === String(valor));
  }
  then(resolve, reject) {
    if (this.acao === "update") {
      const alvo = this.idsAlvo || [...this.store.values()].filter((r) => this._bate(r)).map((r) => r.id);
      for (const id of alvo) { const atual = this.store.get(id); if (atual) this.store.set(id, { ...atual, ...this.payload }); }
      return Promise.resolve({ data: null, error: null }).then(resolve, reject);
    }
    const linhas = [...this.store.values()].filter((r) => this._bate(r));
    return Promise.resolve({ data: linhas, error: null }).then(resolve, reject);
  }
}

(async () => {
  const sessoes = new Map([["A", {
    id: "A", workspace_id: "ws1", canal_id: 10, numero: "5511999999999",
    status: "ativo", aguardando_input: true, no_atual: "n1", fluxo_id: 5,
    updated_at: new Date().toISOString(),
  }]]);
  class QueryFluxoVariaveis {
    eq() { return this; }
    in() { return this; }
    or() { return this; }
    delete() { return this; }
    then(resolve, reject) { return Promise.resolve({ data: null, error: null }).then(resolve, reject); }
  }
  const supabase = {
    from(tabela) {
      if (tabela === "fluxo_sessoes") return new QuerySessoes(sessoes);
      if (tabela === "fluxo_variaveis") return new QueryFluxoVariaveis();
      throw new Error("tabela inesperada: " + tabela);
    },
  };

  const chamadasExecutarAnterior = [];
  const ctx = {
    supabase,
    extensaoFluxoIAAtiva: async () => true,
    CHAVES_EXTENSOES_FLUXO_IA: { retomada: "ext_retomada_ativa" },
    executarFluxo: async (...args) => { chamadasExecutarAnterior.push(args); return true; },
  };
  require("../src/services/fluxo-ia-retomada.js")(ctx);

  const mensagensEnviadas = [];
  const fnEnviar = async (msg) => { mensagensEnviadas.push(msg); return true; };

  // 1) Cliente está em atendimento ativo (sessão A) e pede novo cadastro —
  // A precisa ser finalizada por completo (não só o status).
  await ctx.executarFluxo("ws1", 10, "5511999999999", "quero fazer um novo cadastro", fnEnviar, null, {});
  const aAposNovoCadastro = sessoes.get("A");
  assert.strictEqual(aAposNovoCadastro.status, "finalizado");
  assert.strictEqual(aAposNovoCadastro.aguardando_input, false, "aguardando_input não foi zerado ao finalizar por novo cadastro");
  assert.strictEqual(aAposNovoCadastro.no_atual, null, "no_atual não foi zerado ao finalizar por novo cadastro");

  // 2) Cliente manda uma mensagem neutra depois. A sessão A finalizada não
  // pode voltar a ser oferecida como "recuperável".
  chamadasExecutarAnterior.length = 0;
  mensagensEnviadas.length = 0;
  await ctx.executarFluxo("ws1", 10, "5511999999999", "oi, tudo bem?", fnEnviar, null, {});
  assert.strictEqual(chamadasExecutarAnterior.length, 1, "mensagem neutra deveria seguir direto pro motor principal, sem perguntar sobre retomada");
  assert.ok(!mensagensEnviadas.some((m) => /atendimento anterior/i.test(m)), "sessão finalizada foi oferecida de volta como recuperável");

  console.log("FLUXO_IA_RETOMADA_FINALIZACAO_OK: sessão finalizada por novo cadastro não volta a ser oferecida como recuperável");
})().catch((error) => {
  console.error("FLUXO_IA_RETOMADA_FINALIZACAO_ERRO:", error);
  process.exit(1);
});