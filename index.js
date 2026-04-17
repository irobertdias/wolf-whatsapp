const { Client, LocalAuth } = require("whatsapp-web.js");
const express = require("express");
const cors = require("cors");
const qrcode = require("qrcode");
const { createClient } = require("@supabase/supabase-js");
const fs = require("fs");
const path = require("path");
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

function formatarNumero(numeroRaw) {
  const limpo = numeroRaw.replace("@c.us", "").replace("@lid", "").replace(/\D/g, "");
  if (limpo.length === 13) return `+${limpo.slice(0, 2)} (${limpo.slice(2, 4)}) ${limpo.slice(4, 9)}-${limpo.slice(9)}`;
  if (limpo.length === 12) return `+${limpo.slice(0, 2)} (${limpo.slice(2, 4)}) ${limpo.slice(4, 8)}-${limpo.slice(8)}`;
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
    const { data: existente } = await supabase.from("atendimentos").select("id").eq("numero", numeroLimpo).eq("workspace_id", workspaceId).eq("status", "aberto").single();
    if (!existente) {
      await supabase.from("atendimentos").insert([{
        numero: numeroLimpo, nome: numeroFormatado, mensagem, status: "aberto",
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
    } else {
      resposta = "Olá! Como posso te ajudar?";
    }
  } catch (error) { console.error("Erro na IA:", error.message); resposta = "Desculpe, ocorreu um erro. Tente novamente!"; }
  conversas[numero].push({ role: "assistant", content: resposta });
  return resposta;
}

async function enviarResposta(client, msg, resposta, numeroLimpo) {
  try { await client.sendMessage(`${numeroLimpo}@c.us`, resposta); return true; }
  catch (e1) { try { await msg.reply(resposta); return true; } catch (e2) { console.error(`Nao foi possivel enviar:`, e2.message); return false; } }
}

function apagarPastaSeExistir(caminho) {
  try { if (fs.existsSync(caminho)) { fs.rmSync(caminho, { recursive: true, force: true }); console.log(`Removido: ${caminho}`); } } catch (e) {}
}

function criarSessao(workspaceId, configIA) {
  if (sessoes[workspaceId]?.client) { try { sessoes[workspaceId].client.destroy(); } catch (e) {} }
  sessoes[workspaceId] = {
    client: null, status: "inicializando", qrCode: null,
    numeroConectado: null, configIA: { ...configIA }, conversas: {}, assumidos: new Set()
  };
  const sessao = sessoes[workspaceId];
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: `workspace_${workspaceId}` }),
    puppeteer: {
      executablePath: "/snap/bin/chromium",
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      headless: true
    }
  });
  client.on("qr", async (qr) => {
    try { sessao.qrCode = await qrcode.toDataURL(qr); sessao.status = "aguardando_qr"; console.log(`📱 QR Code gerado para workspace ${workspaceId}!`); } catch (e) {}
  });
  client.on("authenticated", () => { console.log(`🔐 Workspace ${workspaceId} autenticado!`); });
  client.on("ready", () => {
    sessao.status = "conectado"; sessao.qrCode = null;
    console.log(`✅ Workspace ${workspaceId} conectado!`);
    try { const info = client.info; sessao.numeroConectado = info?.wid?.user ? `+${info.wid.user}` : "Conectado"; } catch (e) { sessao.numeroConectado = "Conectado"; }
  });
  client.on("auth_failure", () => { sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null; });
  client.on("disconnected", () => { sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null; console.log(`❌ Workspace ${workspaceId} desconectado!`); });
  client.on("message", async (msg) => {
    if (!numeroValido(msg.from)) return;
    if (msg.fromMe) return;
    const numeroRaw = msg.from;
    const numeroLimpo = normalizarNumero(numeroRaw);
    const texto = msg.body;
    if (!texto || !numeroLimpo) return;
    let nomeContato = formatarNumero(numeroRaw);
    try { const contact = await msg.getContact(); nomeContato = contact.pushname || contact.name || formatarNumero(numeroRaw); } catch (e) {}
    console.log(`📩 [WS:${workspaceId}] De ${nomeContato} (${numeroLimpo}): ${texto.substring(0, 50)}`);
    await salvarMensagem(workspaceId, sessao.configIA.fila, numeroRaw, texto, "cliente", nomeContato);
    if (sessao.assumidos.has(numeroLimpo)) return;
    try {
      const resposta = await responderComIA(sessao, numeroLimpo, texto);
      const enviado = await enviarResposta(client, msg, resposta, numeroLimpo);
      if (enviado) await salvarMensagem(workspaceId, sessao.configIA.fila, numeroRaw, resposta, "bot", nomeContato);
    } catch (error) { console.error(`Erro ao responder [WS:${workspaceId}]:`, error.message); }
  });
  sessao.client = client;
  client.initialize().catch(e => { sessao.status = "desconectado"; console.error(`Erro ao inicializar workspace ${workspaceId}:`, e.message); });
  return sessao;
}

// ROTAS
app.post("/configurar-ia", (req, res) => {
  const { ia, apiKey, prompt, workspaceId, fila } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio" });
  const configIA = { ia: ia || "gpt", apiKey: apiKey || "", prompt: prompt || "Voce e um atendente virtual. Seja simpatico e profissional.", fila: fila || "Fila Principal", workspaceId };
  if (sessoes[workspaceId]) sessoes[workspaceId].configIA = configIA;
  console.log(`🔧 Config atualizada workspace ${workspaceId}: IA=${ia}`);
  res.json({ success: true });
});

app.post("/resetar", async (req, res) => {
  const { workspaceId, ia, apiKey, prompt, fila } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio" });
  try {
    console.log(`🔄 Resetando workspace ${workspaceId}...`);
    if (sessoes[workspaceId]?.client) { try { await sessoes[workspaceId].client.destroy(); } catch (e) {} }
    delete sessoes[workspaceId];
    apagarPastaSeExistir(path.join(__dirname, ".wwebjs_auth", `session-workspace_${workspaceId}`));
    await new Promise(r => setTimeout(r, 2000));
    const configIA = { ia: ia || "gpt", apiKey: apiKey || "", prompt: prompt || "Voce e um atendente virtual.", fila: fila || "Fila Principal", workspaceId };
    criarSessao(workspaceId, configIA);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get("/whatsapp-status", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (!workspaceId || !sessoes[workspaceId]) return res.json({ status: "desconectado", numero: null });
  const sessao = sessoes[workspaceId];
  res.json({ status: sessao.status, numero: sessao.numeroConectado });
});

app.get("/qr", (req, res) => {
  const workspaceId = req.query.workspaceId;
  if (!workspaceId || !sessoes[workspaceId]) {
    return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial"><div style="text-align:center;color:white"><h2 style="color:#dc2626">❌ Sessao nao encontrada</h2></div></body></html>`);
  }
  const sessao = sessoes[workspaceId];
  if (sessao.status === "conectado") {
    return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial"><div style="text-align:center;color:white"><div style="font-size:64px">✅</div><h2 style="color:#16a34a">WhatsApp Conectado!</h2><p style="color:#6b7280">Feche esta janela e clique em "Ja Conectei!"</p></div></body></html>`);
  }
  if (!sessao.qrCode) {
    return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial"><div style="text-align:center;color:white"><h2>⏳ Gerando QR Code...</h2><script>setTimeout(() => location.reload(), 2000)</script></div></body></html>`);
  }
  return res.send(`<html><body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial"><div style="text-align:center;color:white"><h2 style="color:#16a34a">🐺 Wolf System</h2><p style="color:#9ca3af">Escaneie com seu WhatsApp</p><img src="${sessao.qrCode}" style="border-radius:12px;margin:16px 0;max-width:260px" /><script>setTimeout(() => location.reload(), 10000)</script></div></body></html>`);
});

app.post("/assumir", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) sessoes[wsId].assumidos.add(numero);
  await supabase.from("atendimentos").update({ atendente: "Humano", status: "em_atendimento" }).eq("numero", numero).eq("workspace_id", wsId).eq("status", "aberto");
  res.json({ success: true });
});

app.post("/devolver", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) sessoes[wsId].assumidos.delete(numero);
  await supabase.from("atendimentos").update({ atendente: "BOT", status: "aberto" }).eq("numero", numero).eq("workspace_id", wsId);
  res.json({ success: true });
});

app.post("/finalizar", async (req, res) => {
  const { numero, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  if (sessoes[wsId]) { sessoes[wsId].assumidos.delete(numero); delete sessoes[wsId].conversas[numero]; }
  await supabase.from("atendimentos").update({ status: "resolvido" }).eq("numero", numero).eq("workspace_id", wsId);
  res.json({ success: true });
});

app.post("/enviar", async (req, res) => {
  const { numero, mensagem, workspaceId } = req.body;
  const wsId = workspaceId || "1";
  try {
    const sessao = sessoes[wsId];
    if (!sessao?.client) return res.status(500).json({ success: false, error: "WhatsApp nao conectado para este workspace." });
    const numeroEnvio = numero.includes("@") ? numero : `${numero}@c.us`;
    await sessao.client.sendMessage(numeroEnvio, mensagem);
    await supabase.from("mensagens").insert([{ numero, mensagem, de: "humano", workspace_id: wsId }]);
    res.json({ success: true });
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

app.get("/atendimentos", async (req, res) => {
  const { workspaceId } = req.query;
  let query = supabase.from("atendimentos").select("*").order("created_at", { ascending: false });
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
  const todasSessoes = Object.entries(sessoes).map(([wsId, s]) => ({ workspaceId: wsId, status: s.status, numero: s.numeroConectado }));
  res.json({ sessoes: todasSessoes, total: todasSessoes.length });
});

// ============ WEBHOOK META (WABA) ============

// Verificação do webhook pela Meta
app.get("/webhook/meta", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token) {
    // Verifica se o token bate com alguma conexão WABA
    supabase.from("conexoes_waba").select("*").eq("webhook_token", token).eq("ativo", true)
      .then(({ data }) => {
        if (data && data.length > 0) {
          console.log(`✅ Webhook Meta verificado para workspace ${data[0].workspace_id}`);
          res.status(200).send(challenge);
        } else {
          console.log("❌ Webhook token inválido:", token);
          res.sendStatus(403);
        }
      });
  } else {
    res.sendStatus(403);
  }
});

// Recebe mensagens da Meta
app.post("/webhook/meta", async (req, res) => {
  res.sendStatus(200); // Responde imediatamente para a Meta

  try {
    const body = req.body;
    if (body.object !== "whatsapp_business_account") return;

    for (const entry of body.entry || []) {
      const wabaId = entry.id;

      // Busca conexão pelo WABA ID
      const { data: conexao } = await supabase
        .from("conexoes_waba")
        .select("*")
        .eq("waba_id", wabaId)
        .eq("ativo", true)
        .single();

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

          // Pega nome do contato
          const contatos = value.contacts || [];
          const contato = contatos.find(c => c.wa_id === msg.from);
          const nomeContato = contato?.profile?.name || `+${numeroRaw}`;

          console.log(`📩 [WABA:${workspaceId}] De ${nomeContato} (${numeroRaw}): ${texto.substring(0, 50)}`);

          // Salva mensagem do cliente
          await salvarMensagem(workspaceId, conexao.nome || "Fila Principal", numeroRaw, texto, "cliente", nomeContato);

          // Verifica se atendente assumiu
          const sessaoWaba = sessoesWaba[workspaceId];
          if (sessaoWaba?.assumidos?.has(numeroRaw)) continue;

          // Busca config IA do workspace
          const sessao = sessoes[workspaceId];
          if (!sessao?.configIA?.apiKey) continue;

          // Responde com IA
          try {
            const resposta = await responderComIA(sessao, numeroRaw, texto);
            await enviarMensagemWaba(conexao, numeroRaw, resposta);
            await salvarMensagem(workspaceId, conexao.nome || "Fila Principal", numeroRaw, resposta, "bot", nomeContato);
            console.log(`🤖 [WABA:${workspaceId}] IA respondeu para ${nomeContato}`);
          } catch (e) {
            console.error(`Erro ao responder WABA [WS:${workspaceId}]:`, e.message);
          }
        }
      }
    }
  } catch (error) {
    console.error("Erro no webhook Meta:", error.message);
  }
});

// Envia mensagem via API Meta
async function enviarMensagemWaba(conexao, numero, mensagem) {
  const response = await fetch(`https://graph.facebook.com/v19.0/${conexao.phone_number_id}/messages`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${conexao.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: numero,
      type: "text",
      text: { body: mensagem },
    }),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

// Mapa de assumidos para WABA
const sessoesWaba = {};

// Salva conexão WABA
app.post("/waba/salvar", async (req, res) => {
  const { workspaceId, nome, phoneNumberId, wabaId, token, webhookToken } = req.body;
  if (!workspaceId || !phoneNumberId || !token) {
    return res.status(400).json({ success: false, error: "Campos obrigatórios faltando" });
  }
  try {
    // Desativa conexões antigas do workspace
    await supabase.from("conexoes_waba").update({ ativo: false }).eq("workspace_id", workspaceId);
    // Cria nova conexão
    const { data, error } = await supabase.from("conexoes_waba").insert([{
      workspace_id: workspaceId,
      nome: nome || "WhatsApp API",
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      token,
      webhook_token: webhookToken || workspaceId,
      ativo: true,
    }]).select().single();
    if (error) throw error;
    if (!sessoesWaba[workspaceId]) sessoesWaba[workspaceId] = { assumidos: new Set() };
    console.log(`✅ WABA configurada para workspace ${workspaceId}`);
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Testa conexão WABA
app.post("/waba/testar", async (req, res) => {
  const { phoneNumberId, token } = req.body;
  try {
    const response = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}`, {
      headers: { "Authorization": `Bearer ${token}` },
    });
    const data = await response.json();
    if (data.error) return res.json({ success: false, error: data.error.message });
    res.json({ success: true, nome: data.display_phone_number || data.verified_name });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============ FIM WEBHOOK META ============

app.listen(process.env.PORT || 3001, () => {
  console.log(`🚀 Wolf WhatsApp rodando na porta ${process.env.PORT || 3001}`);
  console.log(`🐺 Aguardando clientes conectarem seus WhatsApps...`);
});