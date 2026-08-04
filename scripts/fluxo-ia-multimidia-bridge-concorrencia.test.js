"use strict";
// Cobre a condição de corrida corrigida em capturarArquivoPrivado: RG frente
// e verso enviados quase juntos não podiam mais perder o campo um do outro
// (lost update). Antes da correção, este teste falhava porque a segunda
// escrita sobrescrevia a sessão inteira sem o campo que a primeira acabara
// de gravar.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

function criarSupabaseFake(sessaoInicial) {
  const sessoes = new Map([[sessaoInicial.id, { ...sessaoInicial }]]);

  class QuerySessoes {
    constructor() { this.filtros = []; this.modo = "select"; this.payload = null; this.retornarSelecionados = false; }
    select(campos) {
      if (this.modo === "update") this.retornarSelecionados = true;
      return this;
    }
    update(payload) { this.modo = "update"; this.payload = payload; return this; }
    eq(campo, valor) { this.filtros.push([campo, valor]); return this; }
    async maybeSingle() {
      const id = this.filtros.find((f) => f[0] === "id")?.[1];
      const linha = sessoes.get(id);
      return { data: linha ? { ...linha } : null, error: null };
    }
    then(resolve, reject) {
      return this._executarUpdate().then(resolve, reject);
    }
    async _executarUpdate() {
      const id = this.filtros.find((f) => f[0] === "id")?.[1];
      const updatedAtEsperado = this.filtros.find((f) => f[0] === "updated_at")?.[1];
      const linha = sessoes.get(id);
      if (!linha || (updatedAtEsperado !== undefined && linha.updated_at !== updatedAtEsperado)) {
        return { data: [], error: null };
      }
      sessoes.set(id, { ...linha, ...this.payload });
      return { data: [{ id }], error: null };
    }
  }

  return {
    _sessoes: sessoes,
    from(tabela) {
      if (tabela !== "fluxo_sessoes") throw new Error("tabela inesperada no teste: " + tabela);
      return new QuerySessoes();
    },
    storage: {
      listBuckets: async () => ({ data: [{ name: "documentos-clientes" }], error: null }),
      createBucket: async () => ({ error: null }),
      from: () => ({
        upload: async () => {
          // atraso artificial pra garantir que as duas chamadas concorrentes
          // realmente se sobreponham no tempo, exercitando a corrida.
          await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 20));
          return { error: null };
        },
      }),
    },
  };
}

async function main() {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "wolf-rg-concorrencia-"));
  fs.writeFileSync(path.join(raiz, "rg_frente.jpg"), Buffer.from("frente-do-rg"));
  fs.writeFileSync(path.join(raiz, "rg_verso.jpg"), Buffer.from("verso-do-rg"));

  const supabase = criarSupabaseFake({ id: "sess1", no_atual: "no_rg", variaveis: {}, updated_at: new Date().toISOString() });

  const ctx = {
    app: { get() {} },
    supabase,
    fs,
    path,
    crypto,
    AUDIOS_DIR: raiz,
    executarFluxo: async () => true,
  };
  require("../src/services/fluxo-ia-multimidia-bridge.js")(ctx);

  const configuracao = {
    arquivos_salvar_regras: [
      { id: "rg_frente", nome: "RG - Frente", descricao: "Frente do RG/CIN", variavel: "arquivo_rg_frente", obrigatoria: true },
      { id: "rg_verso", nome: "RG - Verso", descricao: "Verso do RG/CIN", variavel: "arquivo_rg_verso", obrigatoria: true },
    ],
  };
  const base = { workspaceId: "ws1", canalId: 1, numero: "5511999999999", sessao: { id: "sess1" }, configuracao };
  const identidade = { nome: "Maria Silva", cpf: "01234567890" };

  const [resultadoFrente, resultadoVerso] = await Promise.all([
    ctx.capturarArquivoPrivado({
      ...base,
      analise: { regraArquivoId: "rg_frente", nomeArquivo: "rg_frente.jpg", mime: "image/jpeg", ladoDocumento: "frente", dadosExtraidos: identidade },
    }),
    ctx.capturarArquivoPrivado({
      ...base,
      analise: { regraArquivoId: "rg_verso", nomeArquivo: "rg_verso.jpg", mime: "image/jpeg", ladoDocumento: "verso", dadosExtraidos: identidade },
    }),
  ]);

  assert.ok(resultadoFrente, "captura da frente não retornou resultado");
  assert.ok(resultadoVerso, "captura do verso não retornou resultado");

  const sessaoFinal = supabase._sessoes.get("sess1");
  assert.equal(sessaoFinal.variaveis.arquivo_rg_frente_validado, "SIM", "flag da frente foi perdida na corrida (lost update)");
  assert.equal(sessaoFinal.variaveis.arquivo_rg_verso_validado, "SIM", "flag do verso foi perdida na corrida (lost update)");
  assert.ok(sessaoFinal.variaveis.arquivo_rg_frente, "arquivo da frente não foi salvo");
  assert.ok(sessaoFinal.variaveis.arquivo_rg_verso, "arquivo do verso não foi salvo");
  assert.equal(sessaoFinal.variaveis.rg_validado, "SIM", "RG não ficou validado com as duas partes presentes");

  console.log("FLUXO_IA_MULTIMIDIA_BRIDGE_CONCORRENCIA_OK: RG frente e verso concorrentes não se sobrescrevem mais");
}

main().catch((error) => {
  console.error("FLUXO_IA_MULTIMIDIA_BRIDGE_CONCORRENCIA_ERRO:", error);
  process.exit(1);
});
