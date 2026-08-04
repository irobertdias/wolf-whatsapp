"use strict";
// Script de correção GENÉRICO — varre todos os fluxos de todos os workspaces
// procurando blocos "Fluxo por IA" que tenham, na lista de campos a
// perguntar ao cliente, uma variável que outro bloco do mesmo fluxo (bloco
// "variavel", saída de HTTP/webhook ou saída de OpenAI) já preenche
// sozinho. Esse é o padrão exato do bug histórico do fluxo 24/abcservicos
// (rg_validado, dados_contrato_confirmados, etapa_atendimento,
// resultado_final marcados como campo a coletar), generalizado para
// qualquer workspace/fluxo.
//
// Por padrão roda em modo LEITURA (só lista o que encontrou). Só grava no
// banco com --apply, e sempre faz backup do fluxo original antes de gravar.

const fs = require("fs");
const path = require("path");
const { coletarVariaveisProduzidasPorOutrosBlocos } = require("../src/shared/fluxo-validator");

function lista(valor) {
  if (Array.isArray(valor)) return valor;
  if (typeof valor !== "string") return [];
  try {
    const convertido = JSON.parse(valor);
    return Array.isArray(convertido) ? convertido : [];
  } catch {
    return [];
  }
}

// Analisa um fluxo e retorna { alterou, nos, achados } — achados é a lista
// de { noId, campo, blocoProdutor } removidos; nos é a nova lista de nós
// (só difere da original se alterou === true).
function corrigirFluxo(registro) {
  const nosOriginais = lista(registro.nos);
  const produzidas = coletarVariaveisProduzidasPorOutrosBlocos(nosOriginais);
  const achados = [];

  const nos = nosOriginais.map((no) => {
    if (no?.tipo !== "fluxo_ia") return no;
    const variaveis = Array.isArray(no?.dados?.variaveis) ? no.dados.variaveis : [];
    if (!variaveis.length) return no;

    const variaveisFiltradas = variaveis.filter((campo) => {
      const nomeNormalizado = String(campo?.nome || "").trim().toLowerCase();
      const blocoProdutor = produzidas.get(nomeNormalizado);
      if (blocoProdutor && String(blocoProdutor) !== String(no.id)) {
        achados.push({ noId: no.id, campo: campo?.nome, blocoProdutor });
        return false;
      }
      return true;
    });

    if (variaveisFiltradas.length === variaveis.length) return no;
    return { ...no, dados: { ...no.dados, variaveis: variaveisFiltradas } };
  });

  return { alterou: achados.length > 0, nos, achados };
}

async function executarArquivo(arquivo, destino) {
  const original = JSON.parse(fs.readFileSync(arquivo, "utf8"));
  const resultado = corrigirFluxo(original);
  if (!resultado.alterou) {
    console.log("NENHUM_PROBLEMA_ENCONTRADO_NO_ARQUIVO=" + arquivo);
    return;
  }
  for (const achado of resultado.achados) {
    console.log(`ACHADO arquivo=${arquivo} no=${achado.noId} campo=${achado.campo} produzido_por=${achado.blocoProdutor}`);
  }
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, JSON.stringify({ ...original, nos: resultado.nos }, null, 2) + "\n", "utf8");
  console.log("ARQUIVO_CORRIGIDO=" + destino);
}

async function executarBanco(aplicar) {
  const ctx = require("../src/config/env");
  require("../src/config/supabase")(ctx);

  const { data: fluxos, error } = await ctx.supabase
    .from("fluxos")
    .select("id,workspace_id,nome,nos")
    .order("workspace_id", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw error;
  if (!fluxos || !fluxos.length) {
    console.log("NENHUM_FLUXO_ENCONTRADO");
    return;
  }

  const afetados = [];
  for (const fluxo of fluxos) {
    const resultado = corrigirFluxo(fluxo);
    if (!resultado.alterou) continue;
    afetados.push({ fluxo, resultado });
    console.log(`\n=== fluxo id=${fluxo.id} workspace=${fluxo.workspace_id} nome="${fluxo.nome}" ===`);
    for (const achado of resultado.achados) {
      console.log(`  - bloco "${achado.noId}": remover campo "${achado.campo}" (já é preenchido pelo bloco "${achado.blocoProdutor}")`);
    }
  }

  console.log(`\nTOTAL_FLUXOS_ANALISADOS=${fluxos.length}`);
  console.log(`TOTAL_FLUXOS_COM_PROBLEMA=${afetados.length}`);

  if (!afetados.length) return;

  if (!aplicar) {
    console.log("\nDRY_RUN_OK: nenhum dado foi alterado. Rode novamente com --apply para gravar as correções acima.");
    return;
  }

  const pastaBackup = process.platform === "win32"
    ? path.resolve("D:/outputs/Wolf/" + new Date().toISOString().slice(0, 10) + "/backup-variaveis-internas-fluxo-ia")
    : "/root/backups/variaveis-internas-fluxo-ia";
  fs.mkdirSync(pastaBackup, { recursive: true });
  const carimbo = new Date().toISOString().replace(/[:.]/g, "-");

  for (const { fluxo, resultado } of afetados) {
    const backup = path.join(pastaBackup, `fluxo-${fluxo.id}-${fluxo.workspace_id}-before-${carimbo}.json`);
    fs.writeFileSync(backup, JSON.stringify(fluxo, null, 2) + "\n", "utf8");

    const nosParaGravar = Array.isArray(fluxo.nos) ? resultado.nos : JSON.stringify(resultado.nos);
    const { error: updateError } = await ctx.supabase
      .from("fluxos")
      .update({ nos: nosParaGravar })
      .eq("id", fluxo.id)
      .eq("workspace_id", fluxo.workspace_id);
    if (updateError) {
      console.error(`ERRO_AO_ATUALIZAR fluxo=${fluxo.id} workspace=${fluxo.workspace_id}: ${updateError.message} (backup salvo em ${backup})`);
      continue;
    }
    console.log(`FLUXO_ATUALIZADO_OK id=${fluxo.id} workspace=${fluxo.workspace_id} backup=${backup}`);
  }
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
    console.error("CORRECAO_VARIAVEIS_INTERNAS_ERRO:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { corrigirFluxo };
