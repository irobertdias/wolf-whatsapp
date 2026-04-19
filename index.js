const { Client, LocalAuth } = require("whatsapp-web.js");
const express = require("express");
const cors = require("cors");
const qrcode = require("qrcode");
const { createClient } = require("@supabase/supabase-js");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
require("dotenv").config();

const app = express();
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const sessoes = {};
const sessoesWaba = {};

function matarChromium() {
  try { execSync("pkill -9 -f chromium || true", { stdio: "ignore" }); } catch (e) {}
  try { execSync("pkill -9 -f chrome || true", { stdio: "ignore" }); } catch (e) {}
}

function formatarNumero(numeroRaw) {
  const limpo = numeroRaw.replace("@c.us", "").replace("@lid", "").replace(/\D/g, "");
  if (limpo.length === 13) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,9)}-${limpo.slice(9)}`;
  if (limpo.length === 12) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,8)}-${limpo.slice(8)}`;
  return `+${limpo}`;
}

function normalizarNumero(from) {
  if (!from) return "";
  if (from.includes("@c.us")) return from.replace("@c.us", "");
  if (from.includes("@lid")) return from.replace("@lid", "").replace(/\D/g, "");
  return from.replace(/[^0-9]/g, "");
}

function numeroValido(from) {
  if (!from) return false;
  if (from === "status@broadcast") return false;
  if (from.includes("broadcast")) return false;
  if (from.includes("@g.us")) return false;
  if (from.includes("@newsletter")) return false;
  return true;
}

async function salvarMensagem(workspaceId, fila, numeroRaw, mensagem, de, nome) {
  try {
    const numeroLimpo = normalizarNumero(numeroRaw);
    if (!numeroLimpo) return;
    const numeroFormatado = nome || formatarNumero(numeroRaw);
    await supabase.from("mensagens").insert([{ numero: numeroLimpo, mensagem, de, workspace_id: workspaceId }]);
    const { data: existente } = await supabase.from("atendimentos").select("id, status").eq("numero", numeroLimpo).eq("workspace_id", workspaceId).in("status", ["pendente", "aberto", "em_atendimento"]).order("created_at", { ascending: false }).limit(1).single();
    if (!existente) {
      await supabase.from("atendimentos").insert([{
        numero: numeroLimpo, nome: numeroFormatado, mensagem, status: "pendente",
        fila: fila || "Fila Principal", workspace_id: workspaceId,
        atendente: de === "bot" ? "BOT" : de === "humano" ? "Humano" : "Atendente"
      }]);
    } else {
      await supabase.from("atendimentos").update({
        mensagem, atendente: de === "bot" ? "BOT" : de === "humano" ? "Humano" : "Atendente"
      }).eq("id", existente.id);
    }
  } catch (error) { console.error("Erro ao salvar:", error.message); }
}

async function responderComIA(sessao, numero, mensagem) {
  const { configIA, conversas } = sessao;
  if (!conversas[numero]) conversas[numero] = [{ role: "system", content: configIA.prompt }];
  conversas[numero].push({ role: "user", content: mensagem });
  let resposta = "";
  try {
    if (configIA.ia === "gpt") {
      const { default: OpenAI } = await import("openai");
      const openai = new OpenAI({ apiKey: configIA.apiKey });
      const response = await openai.chat.completions.create({ model: "gpt-4o-mini", messages: conversas[numero], max_tokens: 500 });
      resposta = response.choices[0].message.content;
    } else if (configIA.ia === "claude") {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": configIA.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-20250514", max_tokens: 500, system: configIA.prompt, messages: conversas[numero].filter(m => m.role !== "system") })
      });
      const data = await response.json();
      resposta = data?.content?.[0]?.text || "Olá! Como posso te ajudar?";
    } else if (configIA.ia === "gemini") {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent?key=${configIA.apiKey}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: mensagem }] }], systemInstruction: { parts: [{ text: configIA.prompt }] } })
      });
      const data = await response.json();
      resposta = data?.candidates?.[0]?.content?.parts?.[0]?.text || "Olá! Como posso te ajudar?";
    } else if (configIA.ia === "deepseek") {
      const response = await fetch("https://api.deepseek.com/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${configIA.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-chat", messages: conversas[numero], max_tokens: 500 })
      });
      const data = await response.json();
      resposta = data?.choices?.[0]?.message?.content || "Olá! Como posso te ajudar?";
    } else {
      resposta = "Olá! Como posso te ajudar?";
    }
  } catch (error) { console.error("Erro na IA:", error.message); resposta = "Desculpe, ocorreu um erro. Tente novamente!"; }
  conversas[numero].push({ role: "assistant", content: resposta });
  return resposta;
}

async function enviarResposta(client, msg, resposta, numeroLimpo) {
  const numeroSanitizado = String(numeroLimpo).replace(/\D/g, "");
  try { await client.sendMessage(`${numeroSanitizado}@c.us`, resposta); return true; }
  catch (e1) {
    try { await client.sendMessage(`${numeroSanitizado}@lid`, resposta); return true; }
    catch (e2) {
      try { await msg.reply(resposta); return true; }
      catch (e3) { console.error(`Nao foi possivel enviar:`, e3.message); return false; }
    }
  }
}

function apagarPastaSeExistir(caminho) {
  try { if (fs.existsSync(caminho)) { fs.rmSync(caminho, { recursive: true, force: true }); console.log(`Removido: ${caminho}`); } } catch (e) {}
}

// ─── MOTOR DE FLUXOS ────────────────────────────────────────────────────────

function substituirVariaveis(texto, variaveis) {
  if (!texto) return "";
  return texto.replace(/\{\{(\w+)\}\}/g, (match, nome) => variaveis[nome] !== undefined ? variaveis[nome] : match);
}

function avaliarCondicao(variavel, operador, valor, variaveis) {
  const v = String(variaveis[variavel] || "").toLowerCase().trim();
  const c = String(valor || "").toLowerCase().trim();
  switch (operador) {
    case "igual": return v === c;
    case "diferente": return v !== c;
    case "contem": return v.includes(c);
    case "nao_contem": return !v.includes(c);
    case "comeca": return v.startsWith(c);
    case "termina": return v.endsWith(c);
    case "vazio": return !v;
    case "nao_vazio": return !!v;
    case "maior": return parseFloat(v) > parseFloat(c);
    case "menor": return parseFloat(v) < parseFloat(c);
    default: return false;
  }
}

async function executarHttpRequest(dados, variaveis) {
  try {
    const url = substituirVariaveis(dados.url, variaveis);
    const metodo = dados.metodo || "GET";
    let headers = { "Content-Type": "application/json" };
    try { if (dados.headers) headers = { ...headers, ...JSON.parse(substituirVariaveis(dados.headers, variaveis)) }; } catch (e) {}
    const opts = { method: metodo, headers };
    if (metodo !== "GET" && dados.body) { try { opts.body = substituirVariaveis(dados.body, variaveis); } catch (e) {} }
    const resp = await fetch(url, opts);
    const texto = await resp.text();
    let resultado = texto;
    try { resultado = JSON.stringify(JSON.parse(texto)); } catch (e) {}
    if (dados.variavel) variaveis[dados.variavel] = resultado;
    return { sucesso: true };
  } catch (e) { console.error("Erro HTTP Request:", e.message); return { sucesso: false }; }
}

async function executarOpenAI(dados, variaveis, mensagemUsuario) {
  try {
    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey: dados.apiKey });
    const prompt = substituirVariaveis(dados.prompt, variaveis);
    const response = await openai.chat.completions.create({
      model: dados.modelo || "gpt-4o-mini",
      messages: [{ role: "system", content: prompt }, { role: "user", content: mensagemUsuario }],
      max_tokens: 500
    });
    const resposta = response.choices[0].message.content;
    if (dados.variavel) variaveis[dados.variavel] = resposta;
    return resposta;
  } catch (e) { console.error("Erro OpenAI no fluxo:", e.message); return null; }
}

async function executarClaude(dados, variaveis, mensagemUsuario) {
  try {
    const prompt = substituirVariaveis(dados.prompt, variaveis);
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": dados.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: dados.modelo || "claude-sonnet-4-6", max_tokens: 500, system: prompt, messages: [{ role: "user", content: mensagemUsuario }] })
    });
    const data = await response.json();
    const resposta = data?.content?.[0]?.text || "";
    if (dados.variavel) variaveis[dados.variavel] = resposta;
    return resposta;
  } catch (e) { console.error("Erro Claude no fluxo:", e.message); return null; }
}

async function executarScript(codigo, variaveis) {
  try {
    const fn = new Function("variaveis", "fetch", `return (async () => { ${codigo} })();`);
    const resultado = await fn(variaveis, fetch);
    return { sucesso: true, resultado };
  } catch (e) { console.error("Erro no Script:", e.message); return { sucesso: false, resultado: null }; }
}

async function buscarFluxoAtivo(workspaceId) {
  const { data } = await supabase.from("fluxos").select("*").eq("workspace_id", workspaceId).eq("ativo", true).order("created_at", { ascending: false }).limit(1).single();
  return data;
}

async function buscarSessaoFluxo(workspaceId, numero) {
  const { data } = await supabase.from("fluxo_sessoes").select("*").eq("workspace_id", workspaceId).eq("numero", numero).eq("status", "ativo").single();
  return data;
}

async function salvarSessaoFluxo(workspaceId, numero, fluxoId, noAtual, variaveis) {
  const { data: existente } = await supabase.from("fluxo_sessoes").select("id").eq("workspace_id", workspaceId).eq("numero", numero).eq("status", "ativo").single();
  if (existente) {
    await supabase.from("fluxo_sessoes").update({ no_atual: noAtual, variaveis }).eq("id", existente.id);
  } else {
    await supabase.from("fluxo_sessoes").insert([{ workspace_id: workspaceId, fluxo_id: fluxoId, numero, no_atual: noAtual, variaveis, status: "ativo" }]);
  }
}

async function finalizarSessaoFluxo(workspaceId, numero) {
  await supabase.from("fluxo_sessoes").update({ status: "finalizado" }).eq("workspace_id", workspaceId).eq("numero", numero).eq("status", "ativo");
}

function proximoNo(fluxo, noAtualId, saidaIndex) {
  const conexao = fluxo.conexoes.find(c => c.de === noAtualId && c.saidaIndex === saidaIndex);
  if (!conexao) return null;
  return fluxo.nos.find(n => n.id === conexao.para) || null;
}

async function executarFluxo(workspaceId, numero, mensagemCliente, fnEnviar) {
  try {
    const fluxo = await buscarFluxoAtivo(workspaceId);
    if (!fluxo) return false;
    const sessaoFluxo = await buscarSessaoFluxo(workspaceId, numero);
    let noAtualId = sessaoFluxo?.no_atual;
    let variaveis = sessaoFluxo?.variaveis || {};

    if (!noAtualId) {
      if (!verificarTrigger(fluxo, mensagemCliente)) return false;
      const noInicio = fluxo.nos.find(n => n.tipo === "inicio");
      if (!noInicio) return false;
      noAtualId = noInicio.id;
    }

    let iteracoes = 0;
    while (noAtualId && iteracoes < 50) {
      iteracoes++;
      const no = fluxo.nos.find(n => n.id === noAtualId);
      if (!no) break;
      console.log(`🤖 [Fluxo:${workspaceId}] Executando nó: ${no.tipo}`);

      const resultado = await executarNo(no, variaveis, mensagemCliente, fnEnviar, fluxo, numero, workspaceId);

      if (resultado.parar) {
        await finalizarSessaoFluxo(workspaceId, numero);
        return true;
      }

      if (resultado.aguardarInput) {
        // Salva o nó atual para aguardar a resposta do cliente
        await salvarSessaoFluxo(workspaceId, numero, fluxo.id, no.id, variaveis);
        return true;
      }

      if (resultado.salvarVariavel && resultado.salvarEm) {
        variaveis[resultado.salvarEm] = resultado.valor || mensagemCliente;
      }

      noAtualId = resultado.proximoNoId;
    }

    if (noAtualId) await salvarSessaoFluxo(workspaceId, numero, fluxo.id, noAtualId, variaveis);
    else await finalizarSessaoFluxo(workspaceId, numero);
    return true;
  } catch (e) { console.error("Erro no motor de fluxo:", e.message); return false; }
}

function verificarTrigger(fluxo, mensagem) {
  switch (fluxo.trigger_tipo) {
    case "qualquer_mensagem": return true;
    case "primeiro_contato": return true;
    case "palavra_chave": {
      const palavras = (fluxo.trigger_valor || "").split(",").map(p => p.trim().toLowerCase());
      return palavras.some(p => mensagem.toLowerCase().includes(p));
    }
    case "fora_horario": { const hora = new Date().getHours(); return hora < 8 || hora >= 18; }
    default: return false;
  }
}

async function executarNo(no, variaveis, mensagemCliente, fnEnviar, fluxo, numero, workspaceId) {
  const d = no.dados || {};
  switch (no.tipo) {
    case "inicio": {
      const msg = substituirVariaveis(d.mensagem, variaveis);
      if (msg) await fnEnviar(msg);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "texto": {
      const msg = substituirVariaveis(d.texto, variaveis);
      if (msg) await fnEnviar(msg);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "imagem": case "video": case "audio": case "embed": {
      if (d.url) await fnEnviar(d.url + (d.legenda ? `\n${substituirVariaveis(d.legenda, variaveis)}` : ""));
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "input_texto": case "input_email": case "input_website": case "input_numero":
    case "input_telefone": case "input_arquivo": case "input_data": case "input_hora": {
      const sessaoAtual = await buscarSessaoFluxo(workspaceId, numero);
      if (sessaoAtual?.no_atual === no.id) {
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null, salvarVariavel: true, salvarEm: d.variavel, valor: mensagemCliente };
      }
      const pergunta = substituirVariaveis(d.pergunta, variaveis);
      if (pergunta) await fnEnviar(pergunta);
      return { aguardarInput: true, proximoNoId: no.id };
    }
    case "input_avaliacao": {
      const sessaoAtual = await buscarSessaoFluxo(workspaceId, numero);
      if (sessaoAtual?.no_atual === no.id) {
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null, salvarVariavel: true, salvarEm: d.variavel, valor: mensagemCliente };
      }
      const pergunta = substituirVariaveis(d.pergunta, variaveis);
      const escala = Array.from({length: d.max || 5}, (_,i) => i+1).join(" | ");
      if (pergunta) await fnEnviar(`${pergunta}\n\n${escala}`);
      return { aguardarInput: true, proximoNoId: no.id };
    }
    case "input_botao": {
      const sessaoAtual = await buscarSessaoFluxo(workspaceId, numero);
      if (sessaoAtual?.no_atual === no.id) {
        const botoes = d.botoes || [];
        const idx = botoes.findIndex(b => mensagemCliente.toLowerCase().includes(b.toLowerCase()));
        return { proximoNoId: proximoNo(fluxo, no.id, idx >= 0 ? idx : 0)?.id || null };
      }
      const texto = substituirVariaveis(d.texto, variaveis);
      const botoes = (d.botoes || []).map((b, i) => `${i+1}. ${b}`).join("\n");
      await fnEnviar(`${texto}\n\n${botoes}`);
      return { aguardarInput: true, proximoNoId: no.id };
    }
    case "input_cards": {
      const sessaoAtual = await buscarSessaoFluxo(workspaceId, numero);
      if (sessaoAtual?.no_atual === no.id) return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      const cards = (d.cards || []).map((c, i) => `${i+1}. *${c.titulo}*\n   ${c.descricao}`).join("\n\n");
      await fnEnviar(cards);
      return { aguardarInput: true, proximoNoId: no.id };
    }
    case "input_pagamento": {
      const sessaoAtual = await buscarSessaoFluxo(workspaceId, numero);
      if (sessaoAtual?.no_atual === no.id) {
        const aprovado = mensagemCliente.toLowerCase().includes("pago") || mensagemCliente.toLowerCase().includes("paguei");
        return { proximoNoId: proximoNo(fluxo, no.id, aprovado ? 0 : 1)?.id || null };
      }
      await fnEnviar(`💳 *Pagamento*\nValor: R$ ${d.valor}\nDescrição: ${d.descricao}\n\nApós pagar, responda *PAGO*.`);
      return { aguardarInput: true, proximoNoId: no.id };
    }
    case "condicao": {
      const resultado = avaliarCondicao(d.variavel, d.operador, d.valor, variaveis);
      return { proximoNoId: proximoNo(fluxo, no.id, resultado ? 0 : 1)?.id || null };
    }
    case "variavel": {
      const valor = substituirVariaveis(d.valor, variaveis);
      if (d.nome) variaveis[d.nome] = valor;
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null, salvarVariavel: true, salvarEm: d.nome, valor };
    }
    case "espera": {
      await new Promise(r => setTimeout(r, (d.segundos || 2) * 1000));
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "teste_ab": {
      const saidaIdx = Math.random() * 100 < (d.percentual_a || 50) ? 0 : 1;
      return { proximoNoId: proximoNo(fluxo, no.id, saidaIdx)?.id || null };
    }
    case "webhook": case "http_request": {
      const result = await executarHttpRequest(d, variaveis);
      return { proximoNoId: proximoNo(fluxo, no.id, result.sucesso ? 0 : 1)?.id || null };
    }
    case "script": {
      await executarScript(d.codigo, variaveis);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "openai": {
      const resposta = await executarOpenAI(d, variaveis, mensagemCliente);
      if (resposta) await fnEnviar(resposta);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "claude_ai": {
      const resposta = await executarClaude(d, variaveis, mensagemCliente);
      if (resposta) await fnEnviar(resposta);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "google_sheets": {
      console.log(`📊 Google Sheets: ${d.acao} em ${d.spreadsheet_id}`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "gmail": {
      console.log(`📨 Gmail: Para ${d.para}, Assunto: ${d.assunto}`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "transferir": {
      const msg = substituirVariaveis(d.mensagem, variaveis);
      if (msg) await fnEnviar(msg);
      await supabase.from("atendimentos").update({ atendente: "Humano", status: "em_atendimento", fila: d.fila || "Fila Principal" }).eq("numero", normalizarNumero(numero)).eq("workspace_id", workspaceId);
      if (sessoes[workspaceId]) sessoes[workspaceId].assumidos.add(normalizarNumero(numero));
      await finalizarSessaoFluxo(workspaceId, numero);
      return { parar: true };
    }
    case "finalizar": {
      const msg = substituirVariaveis(d.mensagem, variaveis);
      if (msg) await fnEnviar(msg);
      await supabase.from("atendimentos").update({ status: "resolvido" }).eq("numero", normalizarNumero(numero)).eq("workspace_id", workspaceId);
      return { parar: true };
    }
    case "redirecionar": {
      if (d.url) await fnEnviar(substituirVariaveis(d.url, variaveis));
      return { parar: true };
    }
    case "reply": {
      const palavras = (d.palavras || "").split(",").map(p => p.trim().toLowerCase());
      const match = palavras.some(p => mensagemCliente.toLowerCase().includes(p));
      if (match) return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      return { proximoNoId: null };
    }
    case "invalido": {
      const msg = substituirVariaveis(d.mensagem, variaveis);
      if (msg) await fnEnviar(msg);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
    case "pular": case "retornar": {
      const alvo = fluxo.nos.find(n => n.id === d.alvo);
      return { proximoNoId: alvo?.id || null };
    }
    case "comando": {
      if (mensagemCliente.startsWith(d.comando || "/")) return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      return { proximoNoId: null };
    }
    default: return { proximoNoId: null };
  }
}

// ─── CRIAÇÃO DE SESSÃO ───────────────────────────────────────────────────────

function criarSessao(workspaceId, configIA) {
  if (sessoes[workspaceId]?.client) {
    try { sessoes[workspaceId].client.destroy(); } catch (e) {}
    matarChromium();
  }
  sessoes[workspaceId] = {
    client: null, status: "inicializando", qrCode: null,
    numeroConectado: null, configIA: { ...configIA }, conversas: {}, assumidos: new Set()
  };
  const sessao = sessoes[workspaceId];
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: `workspace_${workspaceId}` }),
    puppeteer: {
      executablePath: "/snap/bin/chromium",
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--max-old-space-size=512"],
      headless: true
    }
  });
  client.on("qr", async (qr) => {
    try { sessao.qrCode = await qrcode.toDataURL(qr); sessao.status = "aguardando_qr"; console.log(`📱 QR gerado para workspace ${workspaceId}`); } catch (e) {}
  });
  client.on("authenticated", () => { console.log(`🔐 Workspace ${workspaceId} autenticado!`); });
  client.on("ready", () => {
    sessao.status = "conectado"; sessao.qrCode = null;
    console.log(`✅ Workspace ${workspaceId} conectado!`);
    try { sessao.numeroConectado = client.info?.wid?.user ? `+${client.info.wid.user}` : "Conectado"; } catch (e) { sessao.numeroConectado = "Conectado"; }
  });
  client.on("auth_failure", () => { sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null; });
  client.on("disconnected", async () => {
    sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null;
    console.log(`❌ Workspace ${workspaceId} desconectado!`);
    try { await supabase.from("conexoes").update({ status: "desconectado", numero: "" }).eq("workspace_id", workspaceId).eq("status", "conectado"); } catch (e) {}
  });
  client.on("message", async (msg) => {
    if (!numeroValido(msg.from) || msg.fromMe) return;
    const numeroRaw = msg.from;
    const numeroLimpo = normalizarNumero(numeroRaw);
    const texto = msg.body;
    if (!texto || !numeroLimpo) return;
    let nomeContato = formatarNumero(numeroRaw);
    try { const contact = await msg.getContact(); nomeContato = contact.pushname || contact.name || formatarNumero(numeroRaw); } catch (e) {}
    console.log(`📩 [WS:${workspaceId}] ${nomeContato}: ${texto.substring(0, 50)}`);
    await salvarMensagem(workspaceId, sessao.configIA.fila, numeroRaw, texto, "cliente", nomeContato);
    if (sessao.assumidos.has(numeroLimpo)) return;
    const fnEnviar = async (resposta) => {
      const enviado = await enviarResposta(client, msg, resposta, numeroLimpo);
      if (enviado) await salvarMensagem(workspaceId, sessao.configIA.fila, numeroRaw, resposta, "bot", nomeContato);
    };
    const modo = sessao.configIA?.modo || "nenhum";
    if (modo === "fluxo") {
      await executarFluxo(workspaceId, numeroLimpo, texto, fnEnviar);
    } else if (modo === "ia" && sessao.configIA?.apiKey) {
      try {
        const resposta = await responderComIA(sessao, numeroLimpo, texto);
        await fnEnviar(resposta);
      } catch (error) { console.error(`Erro IA [WS:${workspaceId}]:`, error.message); }
    }
  });
  sessao.client = client;
  client.initialize().catch(e => { sessao.status = "desconectado"; console.error(`Erro ao inicializar ${workspaceId}:`, e.message); });
  return sessao;
}

// ─── ROTAS ───────────────────────────────────────────────────────────────────

app.post("/configurar-ia", (req, res) => {
  const { ia, apiKey, prompt, workspaceId, fila, modo } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio" });
  const configIA = { ia: ia || "gpt", apiKey: apiKey || "", prompt: prompt || "Voce e um atendente virtual.", fila: fila || "Fila Principal", workspaceId, modo: modo || "nenhum" };
  if (sessoes[workspaceId]) sessoes[workspaceId].configIA = configIA;
  else criarSessao(workspaceId, configIA);
  res.json({ success: true });
});

app.post("/resetar", async (req, res) => {
  const { workspaceId, ia, apiKey, prompt, fila, modo } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio" });
  try {
    if (sessoes[workspaceId]?.client) { try { await sessoes[workspaceId].client.destroy(); } catch (e) {} }
    delete sessoes[workspaceId];
    matarChromium();
    apagarPastaSeExistir(path.join(__dirname, ".wwebjs_auth", `session-workspace_${workspaceId}`));
    await new Promise(r => setTimeout(r, 3000));
    const configIA = { ia: ia || "gpt", apiKey: apiKey || "", prompt: prompt || "Voce e um atendente virtual.", fila: fila || "Fila Principal", workspaceId, modo: modo || "nenhum" };
    criarSessao(workspaceId, configIA);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/desconectar", async (req, res) => {
  const { workspaceId } = req.body;
  const wsId = workspaceId || "1";
  try {
    if (sessoes[wsId]?.client) { try { await sessoes[wsId].client.destroy(); } catch (e) {} }
    delete sessoes[wsId];
    matarChromium();
    apagarPastaSeExistir(path.join(__dirname, ".wwebjs_auth", `session-workspace_${wsId}`));
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get("/whatsapp-status", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (!workspaceId || !sessoes[workspaceId]) return res.json({ status: "desconectado", numero: null });
  const s = sessoes[workspaceId];
  res.json({ status: s.status, numero: s.numeroConectado });
});

app.get("/qr-data", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (!workspaceId || !sessoes[workspaceId]) return res.json({ status: "desconectado", qr: null, numero: null });
  const s = sessoes[workspaceId];
  res.json({ status: s.status, qr: s.qrCode || null, numero: s.numeroConectado || null });
});

app.get("/qr", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (!workspaceId || !sessoes[workspaceId]) return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center;color:white"><h2 style="color:#dc2626">❌ Sessao nao encontrada</h2></div></body></html>`);
  const s = sessoes[workspaceId];
  if (s.status === "conectado") return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center;color:white"><div style="font-size:64px">✅</div><h2 style="color:#16a34a">Conectado!</h2></div></body></html>`);
  if (!s.qrCode) return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center;color:white"><h2>⏳ Gerando QR...</h2><script>setTimeout(()=>location.reload(),2000)</script></div></body></html>`);
  return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center;color:white"><h2 style="color:#16a34a">🐺 Wolf System</h2><p style="color:#9ca3af">Escaneie com seu WhatsApp</p><img src="${s.qrCode}" style="border-radius:12px;margin:16px 0;max-width:260px"/><script>setTimeout(()=>location.reload(),10000)</script></div></body></html>`);
});

app.post("/assumir", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) sessoes[wsId].assumidos.add(numero);
  await supabase.from("atendimentos").update({ atendente: "Humano", status: "aberto" }).eq("numero", numero).eq("workspace_id", wsId).in("status", ["pendente", "aberto"]);
  res.json({ success: true });
});

app.post("/devolver", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) sessoes[wsId].assumidos.delete(numero);
  await supabase.from("atendimentos").update({ atendente: "BOT", status: "aberto" }).eq("numero", numero).eq("workspace_id", wsId);
  await finalizarSessaoFluxo(wsId, numero);
  res.json({ success: true });
});

app.post("/finalizar", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) { sessoes[wsId].assumidos.delete(numero); delete sessoes[wsId].conversas[numero]; }
  await supabase.from("atendimentos").update({ status: "resolvido" }).eq("numero", numero).eq("workspace_id", wsId);
  await finalizarSessaoFluxo(wsId, numero);
  res.json({ success: true });
});

app.post("/enviar", async (req, res) => {
  const { numero, mensagem, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  try {
    const sessao = sessoes[wsId];
    if (!sessao?.client) return res.status(500).json({ success: false, error: "WhatsApp nao conectado." });
    const numeroSanitizado = String(numero).replace(/\D/g, "");
    let enviado = false;
    try { await sessao.client.sendMessage(`${numeroSanitizado}@c.us`, mensagem); enviado = true; } catch (e1) {
      try { await sessao.client.sendMessage(`${numeroSanitizado}@lid`, mensagem); enviado = true; } catch (e2) { throw new Error(e2.message); }
    }
    if (enviado) {
      await supabase.from("mensagens").insert([{ numero: numeroSanitizado, mensagem, de: "humano", workspace_id: wsId }]);
      res.json({ success: true });
    }
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get("/historico/:numero", async (req, res) => {
  const { numero } = req.params;
  const { workspaceId } = req.query;
  let query = supabase.from("mensagens").select("*").eq("numero", numero).order("created_at", { ascending: true });
  if (workspaceId) query = query.eq("workspace_id", workspaceId);
  const { data } = await query;
  res.json(data || []);
});

app.get("/status", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (workspaceId && sessoes[workspaceId]) {
    const s = sessoes[workspaceId];
    return res.json({ status: s.status, numero: s.numeroConectado, assumidos: [...s.assumidos], conversas_ativas: Object.keys(s.conversas).length });
  }
  res.json({ sessoes: Object.entries(sessoes).map(([wsId, s]) => ({ workspaceId: wsId, status: s.status, numero: s.numeroConectado })), total: Object.keys(sessoes).length });
});

app.get("/webhook/meta", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token) {
    supabase.from("conexoes_waba").select("*").eq("webhook_token", token).eq("ativo", true).then(({ data }) => {
      if (data && data.length > 0) res.status(200).send(challenge);
      else res.sendStatus(403);
    });
  } else res.sendStatus(403);
});

app.post("/webhook/meta", async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body;
    if (body.object !== "whatsapp_business_account") return;
    for (const entry of body.entry || []) {
      const { data: conexao } = await supabase.from("conexoes_waba").select("*").eq("waba_id", entry.id).eq("ativo", true).single();
      if (!conexao) continue;
      const workspaceId = conexao.workspace_id;
      for (const change of entry.changes || []) {
        const value = change.value;
        if (!value?.messages) continue;
        for (const msg of value.messages) {
          if (msg.type !== "text") continue;
          const numeroRaw = msg.from;
          const texto = msg.text?.body;
          if (!texto || !numeroRaw) continue;
          const contato = (value.contacts || []).find(c => c.wa_id === msg.from);
          const nomeContato = contato?.profile?.name || `+${numeroRaw}`;
          await salvarMensagem(workspaceId, conexao.nome || "Fila Principal", numeroRaw, texto, "cliente", nomeContato);
          if (sessoesWaba[workspaceId]?.assumidos?.has(numeroRaw)) continue;
          const fnEnviar = async (resposta) => {
            await enviarMensagemWaba(conexao, numeroRaw, resposta);
            await salvarMensagem(workspaceId, conexao.nome || "Fila Principal", numeroRaw, resposta, "bot", nomeContato);
          };
          const sessao = sessoes[workspaceId];
          const modo = sessao?.configIA?.modo || "nenhum";
          if (modo === "fluxo") {
            await executarFluxo(workspaceId, numeroRaw, texto, fnEnviar);
          } else if (modo === "ia" && sessao?.configIA?.apiKey) {
            try { const resposta = await responderComIA(sessao, numeroRaw, texto); await fnEnviar(resposta); } catch (e) {}
          }
        }
      }
    }
  } catch (error) { console.error("Erro webhook Meta:", error.message); }
});

async function enviarMensagemWaba(conexao, numero, mensagem) {
  const response = await fetch(`https://graph.facebook.com/v19.0/${conexao.phone_number_id}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${conexao.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: numero, type: "text", text: { body: mensagem } }),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

app.post("/waba/salvar", async (req, res) => {
  const { workspaceId, nome, phoneNumberId, wabaId, token, webhookToken } = req.body;
  if (!workspaceId || !phoneNumberId || !token) return res.status(400).json({ success: false, error: "Campos obrigatorios faltando" });
  try {
    await supabase.from("conexoes_waba").update({ ativo: false }).eq("workspace_id", workspaceId);
    const { data, error } = await supabase.from("conexoes_waba").insert([{ workspace_id: workspaceId, nome: nome || "WhatsApp API", phone_number_id: phoneNumberId, waba_id: wabaId, token, webhook_token: webhookToken || workspaceId, ativo: true }]).select().single();
    if (error) throw error;
    if (!sessoesWaba[workspaceId]) sessoesWaba[workspaceId] = { assumidos: new Set() };
    res.json({ success: true, data });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/waba/testar", async (req, res) => {
  const { phoneNumberId, token } = req.body;
  try {
    const response = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}`, { headers: { "Authorization": `Bearer ${token}` } });
    const data = await response.json();
    if (data.error) return res.json({ success: false, error: data.error.message });
    res.json({ success: true, nome: data.display_phone_number || data.verified_name });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.listen(process.env.PORT || 3001, () => {
  console.log(`🚀 Wolf WhatsApp rodando na porta ${process.env.PORT || 3001}`);
  console.log(`🐺 Motor de fluxos ativo!`);
});