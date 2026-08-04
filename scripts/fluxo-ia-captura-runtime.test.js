"use strict";

const assert = require("assert");
const registrarCaptura = require("../src/services/fluxo-ia-captura-deterministica");

async function testarCepPersistidoAntesDoMotor() {
  const noId = "jz4k76r5";
  const estadoKey = `__fluxo_ia_${noId}`;
  const estadoAnterior = {
    valores_coletados: { cidade: "Sao Paulo" },
    consultas: { consulta_cep: { executada: true, retorno: "antigo" } },
    contexto_consultas: { "Consultar disponibilidade": "antigo" },
  };
  const sessao = {
    id: 3106,
    fluxo_id: 77,
    no_atual: noId,
    status: "ativo",
    variaveis: { cidade: "Sao Paulo", [estadoKey]: JSON.stringify(estadoAnterior) },
  };
  const fluxo = {
    id: 77,
    workspace_id: "abccompany",
    nos: [{
      id: noId,
      tipo: "fluxo_ia",
      dados: {
        variaveis: [{ nome: "cep", label: "CEP", tipo: "cep", obrigatoria: true }],
        consultas: [{
          id: "consulta_cep",
          nome: "Consultar disponibilidade",
          variavel_gatilho: "cep",
        }],
      },
    }],
    conexoes: [],
  };
  let persistido = null;
  let baseChamado = 0;
  const ctx = {
    buscarSessaoFluxo: async () => sessao,
    executarFluxo: async () => {
      baseChamado += 1;
      assert.ok(persistido, "o CEP precisa ser persistido antes do motor principal");
      assert.strictEqual(persistido.cep, "08257040");
      const estado = JSON.parse(persistido[estadoKey]);
      assert.strictEqual(estado.valores_coletados.cep, "08257040");
      assert.strictEqual(estado.consultas.consulta_cep, undefined);
      assert.strictEqual(estado.contexto_consultas["Consultar disponibilidade"], undefined);
      return "motor-ok";
    },
    supabase: {
      from(tabela) {
        if (tabela === "fluxos") {
          const query = {
            select() { return query; },
            eq() { return query; },
            limit() { return query; },
            async maybeSingle() { return { data: fluxo, error: null }; },
          };
          return query;
        }
        if (tabela === "fluxo_sessoes") {
          const query = {
            update(payload) {
              persistido = payload.variaveis;
              return query;
            },
            eq() { return query; },
            then(resolve) { return Promise.resolve({ error: null }).then(resolve); },
          };
          return query;
        }
        throw new Error(`Tabela inesperada: ${tabela}`);
      },
    },
  };

  registrarCaptura(ctx);
  const retorno = await ctx.executarFluxo(
    "abccompany", 97, "5511960398327", "08257-040", async () => {}, 77
  );
  assert.strictEqual(retorno, "motor-ok");
  assert.strictEqual(baseChamado, 1);
}

async function testarMensagemSemCepNaoInterfere() {
  let consultasDb = 0;
  let baseChamado = 0;
  const ctx = {
    executarFluxo: async () => { baseChamado += 1; return "ok"; },
    supabase: { from() { consultasDb += 1; throw new Error("nao deveria consultar"); } },
  };
  registrarCaptura(ctx);
  assert.strictEqual(await ctx.executarFluxo("w", 1, "55", "quero atendimento humano"), "ok");
  assert.strictEqual(consultasDb, 0);
  assert.strictEqual(baseChamado, 1);
}

Promise.resolve()
  .then(testarCepPersistidoAntesDoMotor)
  .then(testarMensagemSemCepNaoInterfere)
  .then(() => console.log("FLUXO_IA_CAPTURA_RUNTIME_OK: CEP salvo antes do motor e isolamento validado"))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
