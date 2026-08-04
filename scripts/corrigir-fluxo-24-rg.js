"use strict";

const fs = require("fs");
const path = require("path");

const FLOW_ID = 24;
const WORKSPACE_ID = "abcservicos";
const IDS_ESTADO = [
  "abc_set_dados_confirmados",
  "abc_set_etapa_documentacao",
  "abc_set_resultado_apto",
];

function lista(valor) {
  if (Array.isArray(valor)) return valor;
  if (typeof valor !== "string") return [];
  const convertido = JSON.parse(valor);
  return Array.isArray(convertido) ? convertido : [];
}

function proximoIdConexao(conexoes, base) {
  const existentes = new Set(conexoes.map((item) => String(item.id || "")));
  let id = base;
  let sufixo = 1;
  while (existentes.has(id)) id = base + "_" + sufixo++;
  return id;
}

function noVariavel(id, x, y, nome, valor) {
  return {
    x, y, id, tipo: "variavel",
    dados: { nome, valor, modo_valor: "texto" },
    saidas: ["Proximo"],
  };
}

function corrigirFluxo(registro) {
  if (Number(registro.id) !== FLOW_ID || String(registro.workspace_id) !== WORKSPACE_ID) {
    throw new Error("Fluxo inesperado; esperado id=24 e workspace_id=abcservicos");
  }

  let nos = lista(registro.nos).filter((no) => !IDS_ESTADO.includes(no?.id));
  const conexoesOriginais = lista(registro.conexoes).map((conexao) => ({ ...conexao }));
  const entradaMigrada = conexoesOriginais.find((conexao) =>
    conexao?.de === "ia_negociacao"
    && Number(conexao?.saidaIndex) === 0
    && conexao?.para === "abc_set_dados_confirmados"
  );
  if (entradaMigrada) entradaMigrada.para = "cond_honorarios";
  let conexoes = conexoesOriginais.filter((conexao) =>
    !IDS_ESTADO.includes(conexao?.de) && !IDS_ESTADO.includes(conexao?.para)
  );
  const negociacao = nos.find((no) => no?.id === "ia_negociacao" && no?.tipo === "fluxo_ia");
  const condicao = nos.find((no) => no?.id === "cond_honorarios" && no?.tipo === "condicao");
  if (!negociacao || !condicao) throw new Error("Blocos ia_negociacao/cond_honorarios não encontrados");

  const internosNaoPerguntaveis = new Set([
    "rg_validado", "dados_contrato_confirmados", "etapa_atendimento", "resultado_final",
  ]);
  negociacao.dados = negociacao.dados || {};
  negociacao.dados.variaveis = (Array.isArray(negociacao.dados.variaveis)
    ? negociacao.dados.variaveis : [])
    .filter((campo) => !internosNaoPerguntaveis.has(String(campo?.nome || "")))
    .map((campo) => String(campo?.nome || "") === "rg_numero"
      ? { ...campo, obrigatoria: false, label: "Número do RG/CIN, extraído do documento quando legível; não perguntar separadamente." }
      : campo);

  for (const nomeValidacao of ["arquivo_rg_frente_validado", "arquivo_rg_verso_validado"]) {
    const campo = negociacao.dados.variaveis.find((item) => item?.nome === nomeValidacao);
    if (campo) {
      campo.obrigatoria = true;
      campo.label = nomeValidacao.includes("frente")
        ? "Foto legível da frente do RG/CIN; solicite o arquivo, nunca peça o texto desta variável."
        : "Foto legível do verso do RG/CIN; solicite o arquivo, nunca peça o texto desta variável.";
    }
  }

  condicao.dados = condicao.dados || {};
  condicao.dados.juncao = "AND";
  condicao.dados.condicoes = [
    { valor: "SIM", operador: "=", variavel: "honorarios_aceitos" },
    { valor: "SIM", operador: "=", variavel: "rg_validado" },
    { valor: "SIM", operador: "=", variavel: "arquivo_rg_frente_validado" },
    { valor: "SIM", operador: "=", variavel: "arquivo_rg_verso_validado" },
  ];

  nos.push(
    noVariavel("abc_set_dados_confirmados", 2860, 120, "dados_contrato_confirmados", "SIM"),
    noVariavel("abc_set_etapa_documentacao", 3020, 120, "etapa_atendimento", "Documentacao completa"),
    noVariavel("abc_set_resultado_apto", 3180, 120, "resultado_final", "APTO_PARA_CONTRATO")
  );

  const saidaConfirmada = conexoes.find((item) =>
    item?.de === "ia_negociacao" && Number(item?.saidaIndex) === 0
  );
  if (!saidaConfirmada) throw new Error("Saída Dados confirmados de ia_negociacao não encontrada");
  saidaConfirmada.para = "abc_set_dados_confirmados";

  conexoes.push(
    {
      id: proximoIdConexao(conexoes, "abc_estado_1"),
      de: "abc_set_dados_confirmados", para: "abc_set_etapa_documentacao", saidaIndex: 0,
    },
    {
      id: proximoIdConexao(conexoes, "abc_estado_2"),
      de: "abc_set_etapa_documentacao", para: "abc_set_resultado_apto", saidaIndex: 0,
    },
    {
      id: proximoIdConexao(conexoes, "abc_estado_3"),
      de: "abc_set_resultado_apto", para: "cond_honorarios", saidaIndex: 0,
    }
  );

  const saidaFalsa = conexoes.find((item) =>
    item?.de === "cond_honorarios" && Number(item?.saidaIndex) === 1
  );
  if (!saidaFalsa) throw new Error("Saída falsa de cond_honorarios não encontrada");
  saidaFalsa.para = "ia_negociacao";

  return {
    ...registro,
    nos,
    conexoes,
  };
}

async function executarArquivo(arquivo, destino) {
  const original = JSON.parse(fs.readFileSync(arquivo, "utf8"));
  const corrigido = corrigirFluxo(original);
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, JSON.stringify(corrigido, null, 2) + "\n", "utf8");
  console.log("FLUXO_24_ARQUIVO_CORRIGIDO=" + destino);
}

async function executarBanco(aplicar) {
  const ctx = require("../src/config/env");
  require("../src/config/supabase")(ctx);
  const { data: fluxo, error } = await ctx.supabase.from("fluxos")
    .select("id,workspace_id,nome,nos,conexoes")
    .eq("id", FLOW_ID).eq("workspace_id", WORKSPACE_ID).maybeSingle();
  if (error) throw error;
  if (!fluxo) throw new Error("Fluxo 24 do workspace abcservicos não encontrado");
  const corrigido = corrigirFluxo(fluxo);
  if (!aplicar) {
    console.log("DRY_RUN_OK: use --apply para gravar; nenhum dado foi alterado");
    return;
  }

  const pastaBackup = process.platform === "win32"
    ? path.resolve("D:/outputs/Wolf/2026-08-03/backup-fluxo-24-servidor")
    : "/root/backups";
  fs.mkdirSync(pastaBackup, { recursive: true });
  const carimbo = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(pastaBackup, "fluxo-24-abcservicos-before-rg-" + carimbo + ".json");
  fs.writeFileSync(backup, JSON.stringify(fluxo, null, 2) + "\n", "utf8");

  const nos = Array.isArray(fluxo.nos) ? corrigido.nos : JSON.stringify(corrigido.nos);
  const conexoes = Array.isArray(fluxo.conexoes) ? corrigido.conexoes : JSON.stringify(corrigido.conexoes);
  const { error: updateError } = await ctx.supabase.from("fluxos")
    .update({ nos, conexoes })
    .eq("id", FLOW_ID).eq("workspace_id", WORKSPACE_ID);
  if (updateError) throw updateError;
  console.log("FLUXO_24_ATUALIZADO_OK backup=" + backup);
}

async function main() {
  const args = process.argv.slice(2);
  const indiceArquivo = args.indexOf("--file");
  if (indiceArquivo >= 0) {
    const arquivo = path.resolve(args[indiceArquivo + 1] || "");
    const indiceOut = args.indexOf("--out");
    const destino = path.resolve(indiceOut >= 0 ? args[indiceOut + 1] : arquivo.replace(/\.json$/i, "-corrigido.json"));
    return executarArquivo(arquivo, destino);
  }
  return executarBanco(args.includes("--apply"));
}

if (require.main === module) {
  main().catch((error) => {
    console.error("CORRECAO_FLUXO_24_ERRO:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { corrigirFluxo };