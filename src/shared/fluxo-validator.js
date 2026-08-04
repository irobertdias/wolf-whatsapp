"use strict";

const ROOT_TYPES = new Set(["inicio", "gatilho_crm"]);

// Nomes de variáveis que outros blocos do próprio fluxo já preenchem
// automaticamente (bloco "variavel", saída de HTTP/webhook, saída de OpenAI).
// Um campo com esse nome dentro de um bloco "Fluxo por IA" nunca deve ser
// perguntado ao cliente — ele é calculado internamente pelo fluxo.
function coletarVariaveisProduzidasPorOutrosBlocos(nodes) {
  const produzidas = new Map();
  for (const node of nodes) {
    const data = node?.dados || {};
    if (node?.tipo === "variavel") {
      const nome = String(data.nome || "").trim().toLowerCase();
      if (nome) produzidas.set(nome, node.id);
      continue;
    }
    if (node?.tipo === "webhook" || node?.tipo === "http_request") {
      const respostaNome = String(data.variavel_resposta || "").trim().toLowerCase();
      if (respostaNome) produzidas.set(respostaNome, node.id);
      const statusNome = String(data.variavel_status || "").trim().toLowerCase();
      if (statusNome) produzidas.set(statusNome, node.id);
      continue;
    }
    if (node?.tipo === "openai") {
      const nome = String(data.variavel_resposta || "").trim().toLowerCase();
      if (nome) produzidas.set(nome, node.id);
    }
  }
  return produzidas;
}

function validateFlowForActivation(flow) {
  const errors = [];
  const warnings = [];
  const nodes = Array.isArray(flow?.nos) ? flow.nos : [];
  const edges = Array.isArray(flow?.conexoes) ? flow.conexoes : [];
  const byId = new Map(nodes.map((node) => [String(node.id), node]));
  const outgoing = (id, output) => edges.filter((edge) => String(edge.de) === String(id)
    && (output === undefined || Number(edge.saidaIndex || 0) === Number(output)));
  const incoming = (id) => edges.filter((edge) => String(edge.para) === String(id));
  const variaveisProduzidasPorOutrosBlocos = coletarVariaveisProduzidasPorOutrosBlocos(nodes);

  if (!nodes.length) errors.push("O fluxo não possui blocos.");
  const starts = nodes.filter((node) => node.tipo === "inicio");
  if (starts.length !== 1) errors.push(`O fluxo precisa ter exatamente um bloco Início; encontrados: ${starts.length}.`);

  for (const edge of edges) {
    if (!byId.has(String(edge.de))) errors.push(`Conexão ${edge.id || "sem id"} parte de um bloco inexistente.`);
    if (!byId.has(String(edge.para))) errors.push(`Conexão ${edge.id || "sem id"} aponta para um bloco inexistente.`);
  }

  for (const node of nodes) {
    const data = node.dados || {};
    if (!ROOT_TYPES.has(node.tipo) && incoming(node.id).length === 0) {
      errors.push(`Bloco ${node.id} (${node.tipo}) está órfão, sem nenhuma entrada.`);
    }
    if (node.tipo === "inicio" && outgoing(node.id, 0).length !== 1) {
      errors.push(`O bloco Início ${node.id} precisa ter uma única saída conectada.`);
    }
    if (node.tipo === "gatilho_crm" && data.ativo !== false && outgoing(node.id, 0).length !== 1) {
      errors.push(`Gatilho CRM ${node.id} está ativo, mas não possui uma única saída conectada.`);
    }
    if (node.tipo !== "fluxo_ia") continue;

    const fields = Array.isArray(data.variaveis) ? data.variaveis.filter((field) => field?.nome) : [];
    if (!fields.length) {
      if (!String(data.prompt || "").trim()) errors.push(`Fluxo por IA conversacional ${node.id} está sem prompt.`);
      continue;
    }
    if (!String(data.apiKey || data.api_key || "").trim()) errors.push(`Fluxo por IA ${node.id} está sem API Key.`);
    if (outgoing(node.id, 0).length !== 1) errors.push(`Fluxo por IA ${node.id}: conecte a saída Dados confirmados.`);
    if (outgoing(node.id, 1).length !== 1) errors.push(`Fluxo por IA ${node.id}: conecte a saída Erro a um tratamento seguro.`);
    if (Number(data.limite_recusas ?? 5) > 0 && outgoing(node.id, 2).length !== 1) {
      errors.push(`Fluxo por IA ${node.id}: conecte a saída Limite de recusas.`);
    }
    for (const field of fields) {
      const nomeNormalizado = String(field.nome).trim().toLowerCase();
      const blocoProdutor = variaveisProduzidasPorOutrosBlocos.get(nomeNormalizado);
      if (blocoProdutor && String(blocoProdutor) !== String(node.id)) {
        errors.push(`Fluxo por IA ${node.id}: a variável '${field.nome}' é definida automaticamente pelo bloco '${blocoProdutor}' — remova-a da lista de campos do bloco de IA, ela não deve ser perguntada ao cliente.`);
      }
    }
    const duplicateFields = fields.map((field) => String(field.nome).trim().toLowerCase())
      .filter((name, index, all) => all.indexOf(name) !== index);
    if (duplicateFields.length) errors.push(`Fluxo por IA ${node.id} possui variáveis duplicadas: ${[...new Set(duplicateFields)].join(", ")}.`);
    const queries = Array.isArray(data.consultas) ? data.consultas : [];
    for (const query of queries) {
      const trigger = String(query?.variavel_gatilho || "").trim();
      if (!trigger) errors.push(`Fluxo por IA ${node.id} possui consulta sem variável de gatilho.`);
      else if (!fields.some((field) => String(field.nome) === trigger)) {
        errors.push(`Fluxo por IA ${node.id}: a consulta usa a variável inexistente ${trigger}.`);
      }
      if (String(query?.acao_indisponibilidade || "").toLowerCase() === "finalizar") {
        if (!String(query?.resultado_disponivel || "").trim()) {
          errors.push(`Fluxo por IA ${node.id}: informe o retorno que significa disponibilidade na consulta ${query?.nome || query?.id || "sem nome"}.`);
        }
        if (!String(query?.resultado_indisponivel || "").trim()) {
          errors.push(`Fluxo por IA ${node.id}: informe o retorno que significa indisponibilidade na consulta ${query?.nome || query?.id || "sem nome"}.`);
        }
        if (!String(query?.mensagem_indisponibilidade || "").trim()) {
          errors.push(`Fluxo por IA ${node.id}: informe a mensagem final da consulta ${query?.nome || query?.id || "sem nome"}.`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

module.exports = { validateFlowForActivation, coletarVariaveisProduzidasPorOutrosBlocos };
module.exports._test = { coletarVariaveisProduzidasPorOutrosBlocos };
