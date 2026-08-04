"use strict";
const assert = require("assert");
const { resultadoIndisponivel, extrairCep, pedeNovoCadastro, deveFinalizarNegativo, mensagemConfiguradaNegativa } = require("../src/services/fluxo-ia-consulta-guard")._test;

assert.strictEqual(resultadoIndisponivel("Não temos disponibilidade para esse CEP"), true);
assert.strictEqual(resultadoIndisponivel("No momento estamos sem cobertura"), true);
assert.strictEqual(resultadoIndisponivel("Temos disponibilidade para esse CEP"), false);
assert.strictEqual(extrairCep("74480150"), "74480150");
assert.strictEqual(extrairCep("CEP 74480-150"), "74480150");
assert.strictEqual(extrairCep("número da casa 220"), null);
assert.strictEqual(extrairCep("telefone 62981519991"), null);
assert.strictEqual(pedeNovoCadastro("quero iniciar um novo cadastro"), true);
assert.strictEqual(pedeNovoCadastro("quero continuar com outro CEP"), false);
assert.strictEqual(deveFinalizarNegativo({ retorno_negativo_finalizar_atendimento: true }), true);
assert.strictEqual(deveFinalizarNegativo({ acao_indisponibilidade: "finalizar" }), true);
assert.strictEqual(deveFinalizarNegativo({ retorno_negativo_finalizar_atendimento: false }), false);
assert.strictEqual(mensagemConfiguradaNegativa({ retorno_negativo_mensagem: "Encerrado" }), "Encerrado");
assert.strictEqual(mensagemConfiguradaNegativa({ mensagem_indisponibilidade: "Sem cobertura" }), "Sem cobertura");

async function testarEncerramentoTerminal() {
  const operacoes = [];
  class Query {
    constructor(tabela) { this.tabela = tabela; this.acao = "select"; this.filtros = []; this.payload = null; }
    select() { return this; }
    update(payload) { this.acao = "update"; this.payload = payload; operacoes.push(this); return this; }
    delete() { this.acao = "delete"; operacoes.push(this); return this; }
    upsert(payload) { this.acao = "upsert"; this.payload = payload; operacoes.push(this); return this; }
    eq(campo, valor) { this.filtros.push(["eq", campo, valor]); return this; }
    in(campo, valor) { this.filtros.push(["in", campo, valor]); return this; }
    or() { return this; }
    order() { return this; }
    limit() { return this; }
    async maybeSingle() {
      if (this.tabela === "fluxos") return { data: { id: 1, workspace_id: "abc", nos: [{ id: "n1", tipo: "fluxo_ia", dados: { consultas: [{ retorno_negativo_finalizar_atendimento: true, retorno_negativo_mensagem: "Encerrado" }] } }] }, error: null };
      if (this.tabela === "workspaces") return { data: { bloqueio_pos_finalizacao_horas: 48 }, error: null };
      return { data: null, error: null };
    }
    then(resolve, reject) {
      const data = this.tabela === "fluxo_variaveis" && this.acao === "select" ? [] : null;
      return Promise.resolve({ data, error: null }).then(resolve, reject);
    }
  }

  const enviadas = [];
  let finalizacoes = 0;
  const ctx = {
    supabase: { from: tabela => new Query(tabela) },
    CHAVES_EXTENSOES_FLUXO_IA: { consultaNegativa: "consulta" },
    extensaoFluxoIAAtiva: async () => true,
    buscarSessaoFluxo: async () => ({ fluxo_id: 1, no_atual: "n1", variaveis: {} }),
    finalizarSessaoFluxo: async () => { finalizacoes += 1; },
    substituirVariaveis: valor => valor,
    executarFluxo: async (_workspace, _canal, _numero, _mensagem, enviar) => {
      await enviar("Nao temos disponibilidade para esse CEP");
      await enviar("Nao consegui confirmar essa informacao agora");
      return true;
    },
  };

  require("../src/services/fluxo-ia-consulta-guard")(ctx);
  await ctx.executarFluxo("abc", 25, "+5511999999999", "06361-400", mensagem => { enviadas.push(mensagem); return true; });

  assert.deepStrictEqual(enviadas, ["Encerrado"], "nenhuma resposta pode sair depois da mensagem terminal");
  assert.strictEqual(finalizacoes, 1);
  const encerramento = operacoes.find(item => item.tabela === "fluxo_sessoes" && item.payload?.status === "finalizado");
  assert.ok(encerramento, "a sessao precisa ser finalizada diretamente pelo guard isolado");
  assert.ok(encerramento.filtros.some(item => item[0] === "in" && item[1] === "numero" && item[2].includes("+5511999999999")), "deve encerrar tambem a variante com +");
}

// Com a trava ativa, uma mensagem que não é CEP nem pedido de reinício não
// pode mais receber a frase fixa hardcoded — precisa chegar ao motor
// principal (Fluxo por IA / IA livre) com uma nota de contexto interno,
// pra responder com naturalidade em vez de travar como chatbot.
async function testarMensagemForaDeCepDuranteTravaNaoRecebeRespostaFixa() {
  class Query {
    constructor(tabela) { this.tabela = tabela; this.acao = "select"; this.filtros = []; this.payload = null; }
    select() { return this; }
    update(payload) { this.acao = "update"; this.payload = payload; return this; }
    delete() { this.acao = "delete"; return this; }
    upsert(payload) { this.acao = "upsert"; this.payload = payload; return this; }
    eq(campo, valor) { this.filtros.push(["eq", campo, valor]); return this; }
    in() { return this; }
    or() { return this; }
    order() { return this; }
    limit() { return this; }
    async maybeSingle() {
      if (this.tabela === "fluxos") return { data: { id: 1, workspace_id: "abc", nos: [{ id: "n1", tipo: "fluxo_ia", dados: {} }] }, error: null };
      return { data: null, error: null };
    }
    then(resolve, reject) {
      // Simula uma trava já registrada anteriormente para este cliente.
      const data = this.tabela === "fluxo_variaveis" && this.acao === "select"
        ? [{ valor: JSON.stringify({ motivo: "indisponibilidade" }), canal_id: 25, updated_at: new Date().toISOString() }]
        : null;
      return Promise.resolve({ data, error: null }).then(resolve, reject);
    }
  }

  let mensagemRecebidaPeloMotor = null;
  const ctx = {
    supabase: { from: tabela => new Query(tabela) },
    CHAVES_EXTENSOES_FLUXO_IA: { consultaNegativa: "consulta" },
    extensaoFluxoIAAtiva: async () => true,
    buscarSessaoFluxo: async () => ({ fluxo_id: 1, no_atual: "n1", variaveis: {} }),
    finalizarSessaoFluxo: async () => {},
    substituirVariaveis: valor => valor,
    executarFluxo: async (_workspace, _canal, _numero, mensagem) => {
      mensagemRecebidaPeloMotor = mensagem;
      return true;
    },
  };

  require("../src/services/fluxo-ia-consulta-guard")(ctx);
  await ctx.executarFluxo("abc", 25, "+5511999999999", "obrigado pela ajuda!", () => {});

  assert.ok(mensagemRecebidaPeloMotor, "o motor principal precisa ser chamado mesmo com a trava ativa");
  assert.ok(mensagemRecebidaPeloMotor.startsWith("obrigado pela ajuda!"), "a mensagem original do cliente precisa chegar intacta ao motor");
  assert.ok(/CONTEXTO INTERNO/.test(mensagemRecebidaPeloMotor), "deve incluir a nota de contexto pedindo novo CEP quando fizer sentido");
  assert.doesNotMatch(mensagemRecebidaPeloMotor, /^Para eu continuar, preciso/, "não pode mais responder com a frase fixa antiga, ignorando o que o cliente escreveu");
}

Promise.all([
  testarEncerramentoTerminal(),
  testarMensagemForaDeCepDuranteTravaNaoRecebeRespostaFixa(),
]).then(() => {
  console.log("FLUXO_IA_CONSULTA_GUARD_OK: encerramento terminal, sem reabertura/follow-up, e sem resposta fixa fora do CEP");
}).catch(error => {
  console.error("FLUXO_IA_CONSULTA_GUARD_ERRO:", error);
  process.exit(1);
});