const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const express = require("express");
const cors = require("cors");
const qrcode = require("qrcode");
const { createClient } = require("@supabase/supabase-js");
const fs = require("fs");
const path = require("path");
const ROOT_DIR = path.resolve(__dirname, "../..");
const AUDIOS_DIR = process.env.AUDIOS_DIR || (process.platform === "win32" ? path.join(ROOT_DIR, "audios") : "/root/wolf-whatsapp/audios");
const ctx = {};
const multer = require("multer");
const { execSync } = require("child_process");
const crypto = require("crypto"); // 🆕 v20: hash SHA-256 do telefone pra Meta Conversions API
require("dotenv").config();

// 📨 nodemailer (lazy require — se não tiver instalado, bloco Gmail vai dar erro amigável)
//    Pra ativar Gmail: `cd /root/wolf-whatsapp && npm install nodemailer`
let nodemailer = null;
try { nodemailer = require("nodemailer"); }
catch { console.warn("⚠️ nodemailer não instalado — bloco Gmail não vai funcionar. Rode: npm install nodemailer"); }

// 🆕 Handlers globais — impedem o processo de crashar em unhandled rejections/exceptions.
// Antes, o bug do LocalWebCache causava uncaughtException → PM2 reiniciava (↺ 92 vezes nos logs).
// Agora, se algo similar acontecer no futuro, só loga e segue a vida.
process.on("unhandledRejection", (reason) => {
  console.error("⚠️ [unhandledRejection]", reason?.stack || reason);
});
process.on("uncaughtException", (err) => {
  console.error("⚠️ [uncaughtException]", err?.stack || err);
});

const app = express();
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({ limit: "50mb" }));
app.use("/audios", express.static(AUDIOS_DIR));
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
});

if (!fs.existsSync(AUDIOS_DIR)) fs.mkdirSync(AUDIOS_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, AUDIOS_DIR),
    filename: (req, file, cb) => {
      const ext = file.originalname.split(".").pop() || "webm";
      cb(null, `audio_out_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`);
    }
  }),
  // 🆕 Limite TOTAL alto (100MB) pra aceitar documentos grandes (PDFs, ZIPs até 100MB).
  // Validação POR TIPO acontece no frontend antes do upload (5MB img / 16MB vídeo / 16MB áudio / 100MB doc),
  // que são os limites reais que o WhatsApp aceita. Sem isso, multer rejeitava com erro genérico.
  limits: { fileSize: 100 * 1024 * 1024 }
});

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const sessoes = {};

// Recuperação de histórico sempre roda em baixa prioridade. Apenas um canal é
// lido por vez e qualquer mensagem ao vivo pausa o trabalho daquele canal.
const jobsRecuperacao = new Map();
const jobAtivoPorCanal = new Map();
const filaRecuperacao = [];
const ultimaMensagemAoVivoPorCanal = new Map();
let processandoFilaRecuperacao = false;

// O PM2 envia SIGINT/SIGTERM antes de reiniciar. Fechamos todos os navegadores
// em paralelo e usamos um prazo curto para o restart não ficar preso em um
// Chromium que já esteja travado.
let encerramentoEmAndamento = false;

async function encerrarParaReinicio(sinal) {
  if (encerramentoEmAndamento) return;
  encerramentoEmAndamento = true;
  const clientes = Object.values(sessoes)
    .filter(sessao => sessao?.tipo === "webjs" && sessao?.client)
    .map(sessao => sessao.client);

  console.log(`🧹 [${sinal}] Fechando ${clientes.length} sessão(ões) WebJS antes do reinício...`);
  const fechamento = Promise.allSettled(clientes.map(client => Promise.resolve().then(() => client.destroy())));
  await Promise.race([
    fechamento,
    new Promise(resolve => setTimeout(resolve, 1200)),
  ]);
  process.exit(0);
}

process.once("SIGINT", () => { encerrarParaReinicio("SIGINT").catch(() => process.exit(0)); });
process.once("SIGTERM", () => { encerrarParaReinicio("SIGTERM").catch(() => process.exit(0)); });

// ─── UTILITÁRIOS ─────────────────────────────────────────────────────────────

function matarChromium() {
  try { execSync("pkill -9 -f chromium || true", { stdio: "ignore" }); } catch (e) {}
  try { execSync("pkill -9 -f chrome || true", { stdio: "ignore" }); } catch (e) {}
}

function detectarChromium() {
  const candidatos = ["/snap/bin/chromium","/usr/bin/chromium-browser","/usr/bin/chromium","/usr/bin/google-chrome","/usr/bin/google-chrome-stable"];
  for (const c of candidatos) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return "/usr/bin/chromium-browser";
}

const CHROMIUM_PATH = detectarChromium();
console.log(`🌐 Chromium detectado: ${CHROMIUM_PATH}`);

// 🆕 ═══════════════════════════════════════════════════════════════════════
// TRANSCRIÇÃO DE ÁUDIO — converte áudio do cliente em texto via OpenAI Whisper
// ═══════════════════════════════════════════════════════════════════════
// Quando cliente manda áudio, fluxo/IA/typebot não conseguem processar.
// Esta função baixa o arquivo de áudio salvo, manda pra Whisper API e
// devolve a transcrição em PT-BR.
//
// Requer: OPENAI_API_KEY no .env (chave da OpenAI — a mesma do GPT)
// Custo: ~$0.006 por minuto de áudio (~R$ 0,03/min)
// Devolve: string com transcrição, ou "" se falhar/sem chave/áudio inválido
async function transcreverAudio(filepath, apiKey) {
  if (!apiKey) {
    console.warn("⚠️ [Whisper] Sem apiKey — pulando transcrição");
    return "";
  }
  try {
    if (!fs.existsSync(filepath)) {
      console.warn(`⚠️ [Whisper] Arquivo não existe: ${filepath}`);
      return "";
    }
    // Lê arquivo como buffer e cria Blob (Node 18+ tem File/Blob/FormData nativos)
    const fileBuffer = fs.readFileSync(filepath);
    const fileBlob = new Blob([fileBuffer]);
    const filename = path.basename(filepath);

    const fd = new FormData();
    fd.append("file", fileBlob, filename);
    fd.append("model", "whisper-1");
    fd.append("language", "pt"); // português — força reconhecimento PT-BR
    fd.append("response_format", "json");

    const resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}` },
      body: fd
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error(`❌ [Whisper] API ${resp.status}: ${errText.substring(0, 200)}`);
      return "";
    }

    const data = await resp.json();
    const texto = (data?.text || "").trim();
    if (!texto) console.warn("⚠️ [Whisper] Resposta vazia da API");
    return texto;
  } catch (err) {
    console.error("❌ [Whisper] Erro:", err.message);
    return "";
  }
}

// 🆕 ═══════════════════════════════════════════════════════════════════════
// DEDUPE DE WEBHOOK META — cache em memória de wamids já processados
// ═══════════════════════════════════════════════════════════════════════
// A verificação no banco NÃO resolve race condition entre 2 webhooks
// paralelos: ambos passam pelo SELECT antes de qualquer um INSERT.
// Solução atômica: Set em memória + TTL. Operações .has() e .add() do Set
// são síncronas (atomic dentro do event loop do Node.js), então não há
// janela de race possível.
const wamidsProcessados = new Set();
const WAMID_TTL_MS = 5 * 60 * 1000; // 5 minutos — bem mais que qualquer retry da Meta

function marcarWamidProcessado(wamid) {
  if (!wamid) return;
  wamidsProcessados.add(wamid);
  setTimeout(() => wamidsProcessados.delete(wamid), WAMID_TTL_MS);
}

// 🆕 Dedupe para webhooks de STATUS (sent/delivered/read/failed).
// Chave: `wamid::status` — porque um mesmo wamid legitimamente passa por
// sent → delivered → read, mas a Meta retransmite cada um em duplicata.
const statusProcessados = new Set();
const STATUS_TTL_MS = 5 * 60 * 1000;

function marcarStatusProcessado(wamid, status) {
  if (!wamid || !status) return;
  const key = `${wamid}::${status}`;
  statusProcessados.add(key);
  setTimeout(() => statusProcessados.delete(key), STATUS_TTL_MS);
}

function formatarNumero(numeroRaw) {
  const limpo = numeroRaw.replace("@c.us", "").replace("@lid", "").replace(/\D/g, "");
  if (limpo.length === 13) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,9)}-${limpo.slice(9)}`;
  if (limpo.length === 12) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,8)}-${limpo.slice(8)}`;
  return `+${limpo}`;
}

function normalizarNumero(from) {
  if (!from) return "";
  return from.split("@")[0].replace(/\D/g, "");
}

function numeroValido(from) {
  if (!from) return false;
  if (from === "status@broadcast") return false;
  if (from.includes("broadcast")) return false;
  if (from.includes("@g.us")) return false;
  if (from.includes("@newsletter")) return false;
  return true;
}

function apagarPastaSeExistir(caminho) {
  try { if (fs.existsSync(caminho)) { fs.rmSync(caminho, { recursive: true, force: true }); console.log(`Removido: ${caminho}`); } } catch (e) {}
}

function sessaoWebjsSalva(canalId) {
  const caminho = path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`);
  try { return fs.existsSync(caminho); } catch (e) { return false; }
}

function limparLocksSessaoWebjs(canalId, origem = "auto-reconectar") {
  try {
    const sessaoDir = path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`);
    if (!fs.existsSync(sessaoDir)) return;
    const locks = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
    for (const lock of locks) {
      const lockPath = path.join(sessaoDir, lock);
      try {
        if (fs.existsSync(lockPath) || fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
          fs.unlinkSync(lockPath);
          console.log(`🧹 [${origem}] Canal ${canalId}: removido ${lock}`);
        }
      } catch (e) {}
    }
  } catch (e) {
    console.warn(`⚠️ [${origem}] Canal ${canalId}: erro ao limpar locks:`, e.message);
  }
}


// ─── SINCRONIZAÇÃO BANCO ──────────────────────────────────────────────────────

async function atualizarStatusCanal(canalId, status, numero = "") {
  try {
    await supabase.from("conexoes").update({ status, numero: numero || "" }).eq("id", canalId);
    console.log(`🔄 Canal ${canalId} atualizado: ${status}${numero ? " (" + numero + ")" : ""}`);
  } catch (e) { console.error(`❌ Erro ao atualizar canal ${canalId}:`, e.message); }
}

async function sincronizarStatusPeriodicamente() {
  try {
    for (const canalId of Object.keys(sessoes)) {
      const sessao = sessoes[canalId];
      if (sessao.tipo !== "webjs") continue;
      const statusReal = sessao.status === "conectado" ? "conectado" : "desconectado";
      const numeroReal = sessao.numeroConectado || "";
      const { data } = await supabase.from("conexoes").select("status, numero").eq("id", canalId).single();
      if (data && (data.status !== statusReal || (statusReal === "conectado" && data.numero !== numeroReal))) {
        await atualizarStatusCanal(canalId, statusReal, numeroReal);
      }
    }
  } catch (e) { console.error("Erro no sync periódico:", e.message); }
}

setInterval(sincronizarStatusPeriodicamente, 30000);
// 🔧 FIX: HEARTBEAT WATCHDOG — detecta Chromium zumbi e auto-reconecta
// Problema: Chromium perde a conexão WebSocket com WhatsApp mas NÃO dispara
// o evento "disconnected". Status fica "conectado" mas mensagens param de chegar.
// Só resolve reconectando manualmente → isso aqui automatiza.
//
// A cada 90 segundos, tenta executar um comando simples no Puppeteer.
// Se falhar ou demorar mais de 15s, dispara auto-reconexão silenciosa.
// 🔁 Contador de falhas consecutivas por canal. O getState() do whatsapp-web.js
// é instável (devolve null/estado transitório mesmo conectado), então só
// reconectamos após VÁRIAS falhas seguidas — evita tempestade de reconexão.
const heartbeatFalhas = {};
const HEARTBEAT_LIMITE_FALHAS = 3; // 3 falhas seguidas (~4,5 min) antes de reconectar

async function heartbeatCanais() {
  for (const canalId of Object.keys(sessoes)) {
    const sessao = sessoes[canalId];
    if (sessao.tipo !== "webjs" || sessao.status !== "conectado" || !sessao.client) continue;

    try {
      // Testa se Puppeteer responde (comando mais leve possível)
      const alive = await Promise.race([
        sessao.client.pupPage.evaluate(() => 1),
        new Promise((_, rej) => setTimeout(() => rej(new Error("heartbeat timeout 15s")), 15000))
      ]);

      // Puppeteer respondeu — agora verifica se WhatsApp tá realmente conectado
      const estado = await Promise.race([
        sessao.client.getState(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("getState timeout 15s")), 15000))
      ]);

      if (estado === "CONNECTED") {
        // Tudo certo — zera o contador de falhas desse canal
        heartbeatFalhas[canalId] = 0;
      } else {
        // Estado transitório (null, OPENING, etc.) — conta strike, NÃO reconecta na hora
        heartbeatFalhas[canalId] = (heartbeatFalhas[canalId] || 0) + 1;
        console.log(`💓 [Heartbeat] Canal ${canalId} (${sessao.nome}): estado=${estado} — strike ${heartbeatFalhas[canalId]}/${HEARTBEAT_LIMITE_FALHAS}`);
        if (heartbeatFalhas[canalId] >= HEARTBEAT_LIMITE_FALHAS) {
          heartbeatFalhas[canalId] = 0;
          ctx.reconectarCanalSilencioso(canalId, `heartbeat: estado=${estado} (${HEARTBEAT_LIMITE_FALHAS}x seguidas)`).catch(() => {});
        }
      }
    } catch (e) {
      // Timeout/erro — também conta como strike, não reconecta de cara
      heartbeatFalhas[canalId] = (heartbeatFalhas[canalId] || 0) + 1;
      console.log(`💓 [Heartbeat] Canal ${canalId} (${sessao.nome}): falhou (${e.message}) — strike ${heartbeatFalhas[canalId]}/${HEARTBEAT_LIMITE_FALHAS}`);
      if (heartbeatFalhas[canalId] >= HEARTBEAT_LIMITE_FALHAS) {
        heartbeatFalhas[canalId] = 0;
        ctx.reconectarCanalSilencioso(canalId, `heartbeat: ${e.message} (${HEARTBEAT_LIMITE_FALHAS}x seguidas)`).catch(() => {});
      }
    }
  }
}

// Roda a cada 90 segundos (não sobrecarrega, mas detecta zumbi em no máximo ~2min)
setInterval(heartbeatCanais, 90000);
// Primeira checagem 2 minutos após boot (dá tempo dos canais inicializarem)
setTimeout(heartbeatCanais, 120000);
console.log(`💓 Heartbeat watchdog ativo (checagem a cada 90s)`);

// Auto-rescue de canais WebJS que aparecem como desconectados, mas ainda têm sessão LocalAuth salva.
// Isso evita ter que clicar em "Reconectar" todo dia quando o WhatsApp Web derruba o Chromium.
const autoReconnectEmAndamento = new Set();
const autoReconnectUltimaTentativa = {};
const AUTO_RECONNECT_COOLDOWN_MS = 5 * 60 * 1000;

async function autoResgatarCanaisWebjsSalvos() {
  try {
    const { data: canais, error } = await supabase
      .from("conexoes")
      .select("id, nome, tipo, status, workspace_id")
      .eq("tipo", "webjs");
    if (error) {
      console.warn("⚠️ [auto-rescue] Erro ao buscar canais:", error.message);
      return;
    }

    for (const canal of (canais || [])) {
      const canalId = String(canal.id);
      if (!sessaoWebjsSalva(canalId)) continue;
      if (autoReconnectEmAndamento.has(canalId)) continue;

      const sessao = sessoes[canalId];
      const statusMemoria = sessao?.status || "sem_sessao";
      const statusBanco = canal.status || "desconhecido";
      const jaConectado = sessao?.tipo === "webjs" && sessao.status === "conectado" && sessao.client;
      const emBootOuQr = ["inicializando", "aguardando_qr"].includes(statusMemoria);
      if (jaConectado || emBootOuQr) continue;
      if (statusBanco === "conectado" && statusMemoria !== "desconectado" && statusMemoria !== "sem_sessao") continue;

      const ultima = autoReconnectUltimaTentativa[canalId] || 0;
      if (Date.now() - ultima < AUTO_RECONNECT_COOLDOWN_MS) continue;
      autoReconnectUltimaTentativa[canalId] = Date.now();

      autoReconnectEmAndamento.add(canalId);
      console.log(`🛟 [auto-rescue] Canal ${canalId} (${canal.nome || "sem nome"}): status banco=${statusBanco}, memoria=${statusMemoria}, sessao salva=SIM. Tentando recuperar...`);
      ctx.reconectarCanalSilencioso(canalId, `auto-rescue: banco=${statusBanco}, memoria=${statusMemoria}`)
        .catch(e => console.error(`❌ [auto-rescue] Canal ${canalId}:`, e.message))
        .finally(() => autoReconnectEmAndamento.delete(canalId));
    }
  } catch (e) {
    console.error("❌ [auto-rescue] Erro geral:", e.message);
  }
}

setInterval(autoResgatarCanaisWebjsSalvos, 60000);
setTimeout(autoResgatarCanaisWebjsSalvos, 45000);
console.log("🛟 Auto-rescue WebJS ativo (reconecta sessões salvas desconectadas a cada 60s)");


// ─── MENSAGENS (LÓGICA DE ATENDENTE INTELIGENTE) ──────────────────────────────

// ═════════════════════════════════════════════════════════════════════
// 🎯 ROLETA DE DISTRIBUIÇÃO — distribui leads entrantes automaticamente
// ═════════════════════════════════════════════════════════════════════
// Retorna o email do atendente escolhido, ou null se não deve distribuir.
// Chamada só quando um atendimento NOVO está sendo criado (primeiro contato
// do cliente, sem bot nem humano definido).
async function distribuirViaRoleta(workspaceId, filaDoLead) {
  // 1. Busca config da roleta
  const { data: roleta } = await supabase.from("roleta_config").select("*")
    .eq("workspace_id", workspaceId).maybeSingle();

  if (!roleta || !roleta.ativa) return null;
  const usuariosElegiveis = Array.isArray(roleta.usuarios) ? [...roleta.usuarios] : [];
  if (usuariosElegiveis.length === 0) return null;

  // 2. Respeitar horário comercial?
  if (roleta.apenas_horario_comercial) {
    // 🆕 Comparação em horário de Brasília (servidor pode estar em UTC).
    // Converte "HH:MM" pra minutos totais pra comparar como número (evita bug "9:00" vs "09:00").
    const agora = new Date();
    const hhmmBR = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit", minute: "2-digit", hour12: false
    }).format(agora);
    const toMin = (s) => { const [h, m] = String(s).split(":").map(Number); return (h || 0) * 60 + (m || 0); };
    const minAgora = toMin(hhmmBR);
    const minIni = toMin(roleta.horario_inicio || "00:00");
    const minFim = toMin(roleta.horario_fim || "23:59");
    if (minAgora < minIni || minAgora > minFim) {
      console.log(`🎯 [Roleta] Fora do horário BR (${hhmmBR}, janela ${roleta.horario_inicio}-${roleta.horario_fim}) — lead fica pendente`);
      return null;
    }
  }

  // 3. Respeitar fila? — filtra apenas atendentes da mesma fila do lead
  // 🆕 MULTI-FILA: campo "fila" em usuarios_workspace agora aceita CSV ("FLIX,SKY").
  // Antes: .eq("fila", filaDoLead) só pegava match exato → atendente em "FLIX,SKY" não recebia
  // lead "FLIX" porque o eq compara string completa.
  // Agora: busca todos os atendentes do workspace com fila não-vazia, filtra no JS pra
  // checar se filaDoLead está no CSV de cada um. Mais simples que regex no SQL.
  let listaFinal = usuariosElegiveis;
  if (roleta.respeitar_fila && filaDoLead) {
    const { data: todosUsers } = await supabase.from("usuarios_workspace")
      .select("email, fila").eq("workspace_id", workspaceId);
    const emailsNaFila = new Set(
      (todosUsers || [])
        .filter(u => {
          if (!u.fila) return false;
          const filasDoUser = String(u.fila).split(",").map(s => s.trim()).filter(Boolean);
          return filasDoUser.includes(filaDoLead);
        })
        .map(u => u.email)
    );
    listaFinal = usuariosElegiveis.filter(email => emailsNaFila.has(email));
    if (listaFinal.length === 0) {
      console.log(`🎯 [Roleta] Nenhum atendente da fila "${filaDoLead}" na roleta — fica pendente`);
      return null;
    }
  }

  // 4. Aplica a lógica escolhida
  let escolhido = null;

  if (roleta.tipo === "aleatoria") {
    escolhido = listaFinal[Math.floor(Math.random() * listaFinal.length)];
  }
  else if (roleta.tipo === "ranqueada") {
    // 🆕 Pega o atendente com MENOS atendimentos ativos.
    // Em caso de empate (vários com mesmo count), sorteia entre eles pra distribuir parelho.
    const contagens = [];
    for (const email of listaFinal) {
      const { count } = await supabase.from("atendimentos")
        .select("*", { count: "exact", head: true })
        .eq("atendente", email).eq("workspace_id", workspaceId)
        .in("status", ["pendente", "aberto", "em_atendimento"]);
      contagens.push({ email, count: count || 0 });
    }
    if (contagens.length > 0) {
      const minCount = Math.min(...contagens.map(c => c.count));
      const empatados = contagens.filter(c => c.count === minCount);
      escolhido = empatados[Math.floor(Math.random() * empatados.length)].email;
    }
  }
  else {
    // Balanceada (round-robin) — default
    const idx = (roleta.proximo_index || 0) % listaFinal.length;
    escolhido = listaFinal[idx];
    // Incrementa o ponteiro pra próxima vez
    await supabase.from("roleta_config")
      .update({ proximo_index: (roleta.proximo_index || 0) + 1 })
      .eq("workspace_id", workspaceId);
  }

  return escolhido;
}


// ═══════════════════════════════════════════════════════════════════════════════
// 💰 CRM + ROLETA — vendedor da proposta deve ser o mesmo atendente do lead
// ═══════════════════════════════════════════════════════════════════════════════
function dataHojeSaoPauloISO() {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => partes.find(p => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function atendenteEhEmailReal(valor) {
  const email = String(valor || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return false;
  return !["bot", "humano", "sistema", "system"].includes(email);
}

async function buscarAtendimentoAtivoVenda(workspaceId, canalId, numero) {
  try {
    const numeroLimpo = normalizarNumero(numero);
    let query = supabase.from("atendimentos")
      .select("id, atendente, status, fila")
      .eq("workspace_id", workspaceId)
      .eq("numero", numeroLimpo)
      .in("status", ["pendente", "aberto", "em_atendimento", "bot"])
      .order("updated_at", { ascending: false })
      .limit(1);

    if (canalId) query = query.eq("canal_id", canalId);

    const { data, error } = await query.maybeSingle();
    if (error && error.code !== "PGRST116") {
      console.warn("⚠️ [enviar_venda/roleta] erro buscando atendimento:", error.message);
      return null;
    }
    return data || null;
  } catch (e) {
    console.warn("⚠️ [enviar_venda/roleta] exception buscando atendimento:", e.message);
    return null;
  }
}

async function atualizarIndiceRoletaVendaNoFluxo(fluxo, noId, proximoIndex) {
  try {
    if (!fluxo?.id || !Array.isArray(fluxo.nos)) return;
    const nosAtualizados = fluxo.nos.map(n => {
      if (n.id !== noId) return n;
      return {
        ...n,
        dados: {
          ...(n.dados || {}),
          roleta_vendas_index: proximoIndex,
        },
      };
    });
    const { error } = await supabase.from("fluxos")
      .update({ nos: nosAtualizados, updated_at: new Date().toISOString() })
      .eq("id", fluxo.id);
    if (error) console.warn(`⚠️ [enviar_venda/roleta] não consegui salvar índice da roleta no fluxo ${fluxo.id}: ${error.message}`);
    else fluxo.nos = nosAtualizados;
  } catch (e) {
    console.warn("⚠️ [enviar_venda/roleta] exception salvando índice:", e.message);
  }
}

async function resolverVendedorVendaPelaRoleta(workspaceId, canalId, numero, dadosBloco, fluxo, no) {
  const usarAtendenteAtual = dadosBloco?.usar_vendedor_atendimento !== false;
  const roletaVendasAtiva = dadosBloco?.roleta_vendas_ativa !== false;
  const atendimento = await buscarAtendimentoAtivoVenda(workspaceId, canalId, numero);

  if (usarAtendenteAtual && atendenteEhEmailReal(atendimento?.atendente)) {
    return {
      vendedor: String(atendimento.atendente).trim().toLowerCase(),
      atendimentoId: atendimento.id,
      origem: "atendimento_existente",
    };
  }

  const vendedoresBloco = Array.isArray(dadosBloco?.roleta_vendedores)
    ? dadosBloco.roleta_vendedores.map(v => String(v || "").trim().toLowerCase()).filter(atendenteEhEmailReal)
    : [];

  let vendedor = "";
  let origem = "sem_vendedor";

  if (roletaVendasAtiva && vendedoresBloco.length > 0) {
    const indexAtual = Number.isFinite(Number(dadosBloco?.roleta_vendas_index)) ? Number(dadosBloco.roleta_vendas_index) : 0;
    const idx = ((indexAtual % vendedoresBloco.length) + vendedoresBloco.length) % vendedoresBloco.length;
    vendedor = vendedoresBloco[idx];
    origem = "roleta_vendas_bloco";
    await atualizarIndiceRoletaVendaNoFluxo(fluxo, no?.id, idx + 1);
  } else {
    const vendedorRoletaAtendimento = await distribuirViaRoleta(workspaceId, atendimento?.fila || "");
    if (atendenteEhEmailReal(vendedorRoletaAtendimento)) {
      vendedor = String(vendedorRoletaAtendimento).trim().toLowerCase();
      origem = "roleta_atendimento_global";
    }
  }

  if (!atendenteEhEmailReal(vendedor)) {
    return {
      vendedor: "",
      atendimentoId: atendimento?.id || null,
      origem: roletaVendasAtiva ? "roleta_vendas_sem_usuario" : origem,
    };
  }

  if (atendimento?.id) {
    const { error } = await supabase.from("atendimentos")
      .update({
        atendente: vendedor,
        status: "aberto",
        bloqueado_ia: true,
        bloqueado_fluxo: true,
        bloqueado_typebot: true,
        updated_at: new Date().toISOString(),
      })
      .eq("id", atendimento.id);

    if (error) {
      console.warn(`⚠️ [enviar_venda/roleta] não consegui transferir atendimento ${atendimento.id} para ${vendedor}: ${error.message}`);
    } else {
      console.log(`🎯 [enviar_venda/roleta] venda e atendimento ${atendimento.id} atribuídos para ${vendedor} (origem=${origem})`);
    }
  }

  return {
    vendedor,
    atendimentoId: atendimento?.id || null,
    origem,
  };
}

async function salvarMensagem(workspaceId, canalId, fila, numeroRaw, mensagem, de, nome, providerMessageId = null) {
  try {
    const numeroLimpo = normalizarNumero(numeroRaw);
    if (!numeroLimpo) return;
    const numeroFormatado = nome || formatarNumero(numeroRaw);

    // 🆕 IDEMPOTÊNCIA POR WAMID — se a mensagem já foi salva (webhook duplicado da Meta),
    // pula completamente. Sem isso, cada retry do webhook duplicava mensagens no banco.
    // Só roda a verificação se temos o ID externo (mensagens internas/sistema passam null).
    if (providerMessageId) {
      const { data: jaExiste } = await supabase.from("mensagens")
        .select("id")
        .eq("provider_message_id", providerMessageId)
        .limit(1)
        .maybeSingle();
      if (jaExiste) {
        console.log(`⏭️  [salvarMsg] DUPLICADA (provider_message_id=${String(providerMessageId).substring(0, 24)}...) — pulando`);
        return { duplicada: true };
      }
    }

    await supabase.from("mensagens").insert([{
      numero: numeroLimpo,
      mensagem,
      de,
      workspace_id: workspaceId,
      canal_id: canalId,
      provider_message_id: providerMessageId,  // 🆕 salva wamid pra rastreio + UNIQUE INDEX
    }]);

    // 🆕 ═══════════════════════════════════════════════════════════════
    // VERIFICAÇÃO DE BLOQUEIO PÓS-FINALIZAÇÃO (só pra mensagens DO CLIENTE)
    // ═══════════════════════════════════════════════════════════════
    // Antes de abrir/atualizar atendimento, verifica se existe um atendimento RESOLVIDO recente
    // com bloqueado_ate ainda no futuro. Se existir:
    //   1) NÃO cria/atualiza atendimento ativo (cliente continua "fora do sistema")
    //   2) Mensagem dele JÁ FOI registrada acima (linha 212) — não perde dado
    //   3) Bot manda automático explicando o bloqueio
    // Quando bloqueado_ate passa do agora, o atendimento resolvido é REABERTO no mesmo
    // atendente que finalizou (atendente_finalizou).
    if (de === "cliente") {
      try {
        const { data: ultimoResolvido } = await supabase.from("atendimentos")
          .select("id, bloqueado_ate, atendente_finalizou, fila")
          .eq("numero", numeroLimpo)
          .eq("workspace_id", workspaceId)
          .eq("canal_id", canalId)
          .eq("status", "resolvido")
          .not("bloqueado_ate", "is", null)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (ultimoResolvido?.bloqueado_ate) {
          const bloqueioFim = new Date(ultimoResolvido.bloqueado_ate).getTime();
          const agora = Date.now();

          if (agora < bloqueioFim) {
            // ── AINDA BLOQUEADO ──
            const minutosRestantes = Math.ceil((bloqueioFim - agora) / 60000);
            const horasRestantes = Math.floor(minutosRestantes / 60);
            const minSobra = minutosRestantes % 60;
            const tempoFmt = horasRestantes > 0
              ? `${horasRestantes}h${minSobra > 0 ? ` ${minSobra}min` : ""}`
              : `${minutosRestantes}min`;

            console.log(`🔒 [Bloqueio] ${numeroLimpo} bloqueado por mais ${tempoFmt} — atendimento NÃO reabre`);

            // Envia mensagem automática avisando o cliente (uma vez por bloqueio é o ideal,
            // mas pra simplicidade, envia toda vez que ele tenta — se quiser dedupe, dá pra
            // armazenar última_msg_bloqueio em algum lugar e checar)
            try {
              const sessao = sessoes[canalId];
              if (sessao?.client && sessao.tipo === "webjs") {
                const chatId = `${numeroLimpo}@c.us`;
                const liberacao = new Date(bloqueioFim).toLocaleString("pt-BR", {
                  day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
                });
                const aviso = `🔒 *Atendimento finalizado*\n\nSeu atendimento anterior foi finalizado. Pra evitar contatos repetidos, novos atendimentos nesse número estão temporariamente em standby.\n\n⏰ Você poderá iniciar um novo contato a partir de *${liberacao}*.\n\nObrigado pela compreensão!`;
                await sessao.client.sendMessage(chatId, aviso);
                console.log(`📨 [Bloqueio] Aviso enviado pra ${numeroLimpo}`);
              } else if (sessao?.tipo === "waba") {
                // WABA não envia mensagem automática livre fora da janela 24h — pode dar erro.
                // Pula o aviso pra WABA (regra Meta) e só registra no log.
                console.log(`⏸️ [Bloqueio] WABA — aviso pulado (regra Meta da janela 24h)`);
              }
            } catch (e) {
              console.error("Erro ao enviar aviso de bloqueio:", e.message);
            }

            return { bloqueado: true }; // ⛔ SAI — caller deve parar de processar
          } else {
            // ── BLOQUEIO EXPIROU — REABRE ──
            console.log(`🔓 [Bloqueio] ${numeroLimpo} bloqueio expirou — reabrindo no atendente ${ultimoResolvido.atendente_finalizou}`);

            // Reabre o atendimento original mantendo o histórico, redirecionado pro mesmo atendente
            // (ou pra "Aguardando" se o atendente saiu do workspace)
            let atendenteParaReabrir = ultimoResolvido.atendente_finalizou;
            if (atendenteParaReabrir) {
              const { data: aindaExiste } = await supabase.from("usuarios_workspace")
                .select("email").eq("workspace_id", workspaceId).eq("email", atendenteParaReabrir).maybeSingle();
              const { data: workspace } = await supabase.from("workspaces")
                .select("owner_email").eq("username", workspaceId).single();
              if (!aindaExiste && workspace?.owner_email !== atendenteParaReabrir) {
                console.log(`   → atendente ${atendenteParaReabrir} saiu do workspace, vai pra Aguardando`);
                atendenteParaReabrir = null;
              }
            }

            await supabase.from("atendimentos").update({
              status: atendenteParaReabrir ? "aberto" : "pendente",
              atendente: atendenteParaReabrir,
              mensagem,
              bloqueado_ate: null,         // limpa bloqueio
              atendente_finalizou: null,   // limpa quem finalizou
              updated_at: new Date().toISOString(),
            }).eq("id", ultimoResolvido.id);

            return; // SAI — atendimento já reabriu, não precisa criar novo nem entrar no fluxo abaixo
          }
        }
      } catch (e) {
        console.error("Erro ao verificar bloqueio (ignorando):", e.message);
        // continua o fluxo normal se a verificação falhar
      }
    }
    // 🆕 ═══════════════════════════════════════════════════════════════ FIM BLOQUEIO

    const { data: existente } = await supabase.from("atendimentos").select("id, status, atendente")
      .eq("numero", numeroLimpo).eq("workspace_id", workspaceId).eq("canal_id", canalId)
      .in("status", ["pendente", "aberto", "em_atendimento"])
      .order("created_at", { ascending: false }).limit(1).maybeSingle();

    if (!existente) {
      let atendenteInicial = null;
      let canalTemBot = false;  // rastreia se canal tem IA/fluxo pra log

      if (de === "humano") {
        atendenteInicial = "Humano";
      } else {
        try {
          const { data: canal } = await supabase.from("conexoes").select("modo").eq("id", canalId).single();
          if (canal && (canal.modo === "ia" || canal.modo === "fluxo")) {
            atendenteInicial = "BOT";
            canalTemBot = true;
          }
        } catch (e) { /* sem canal → Aguardando */ }
      }

      // 🆕 ROLETA — atribui atendente MESMO se tem IA/fluxo ativo.
      // O bot continua respondendo normal, mas o atendente já vê o lead na aba dele
      // e pode clicar em "Parar BOT/IA" pra assumir quando quiser.
      if (de === "cliente") {
        try {
          const atendenteRoleta = await distribuirViaRoleta(workspaceId, fila);
          if (atendenteRoleta) {
            atendenteInicial = atendenteRoleta;
            console.log(`🎯 [Roleta] Lead ${numeroLimpo} atribuído a ${atendenteRoleta}${canalTemBot ? " (bot continua ativo)" : ""}`);
          }
        } catch (e) {
          console.error("❌ Roleta falhou (ignorando):", e.message);
        }
      }

      await supabase.from("atendimentos").insert([{
        numero: numeroLimpo,
        nome: numeroFormatado,
        mensagem,
        status: "pendente",
        fila: fila || "Fila Principal",
        workspace_id: workspaceId,
        canal_id: canalId,
        atendente: atendenteInicial
        // bloqueado_ia/fluxo ficam default (false) — bot continua respondendo até atendente clicar "Parar BOT/IA"
      }]);
    } else {
      // 🆕 Sempre seta updated_at explícito pra a lista de atendimentos ordenar pela última atividade real
      // (antes dependia de trigger do Supabase, que pode não existir — agora garantimos sempre).
      const patch = { mensagem, updated_at: new Date().toISOString() };

      // 🆕 Só sobrescreve o atendente se ele NÃO for um email real (atribuído pela roleta).
      // Antes, toda msg do bot sobrescrevia atendente="BOT", roubando o lead do atendente da roleta.
      const atendenteAtual = existente.atendente;
      const atendenteEhEmailReal = !!atendenteAtual && !["BOT", "Humano"].includes(atendenteAtual);

      // 🐛 DEBUG — temporário, ajuda a diagnosticar comportamento da roleta
      console.log(`💾 [salvarMsg] existente.id=${existente.id} de="${de}" atendente_atual="${atendenteAtual}" ehEmailReal=${atendenteEhEmailReal}`);

      if (de === "bot" && !atendenteEhEmailReal) {
        patch.atendente = "BOT";
        console.log(`   → vai setar atendente = "BOT"`);
      } else if (de === "humano") {
        patch.atendente = "Humano";
        console.log(`   → vai setar atendente = "Humano"`);
      } else {
        console.log(`   → mantém atendente atual (${atendenteAtual})`);
      }

      await supabase.from("atendimentos").update(patch).eq("id", existente.id);
    }
  } catch (error) { console.error("Erro ao salvar:", error.message); }
}

// ─── CONFIGURAÇÃO DA IA ───────────────────────────────────────────────────────

async function getConfigCanal(canalId) {
  try {
    const { data } = await supabase.from("conexoes").select("*").eq("id", canalId).single();
    if (data) {
      return {
        canalId: data.id,
        workspaceId: data.workspace_id,
        tipo: data.tipo,
        nome: data.nome,
        numero: data.numero,
        ia: data.ia || "gpt",
        apiKey: data.api_key || "",
        prompt: data.prompt || "",
        fila: data.fila || "Fila Principal",
        modo: data.modo || "nenhum",
        fluxoId: data.fluxo_id || "",
        pararSeAtendente: data.parar_se_atendente !== false,
        phone_number_id: data.phone_number_id,
        waba_id: data.waba_id,
        token: data.token_waba,
        webhook_token: data.webhook_token,
        // 🆕 TYPEBOT — campos novos pra modo === "typebot"
        typebot_url: data.typebot_url || "",
        typebot_msg_invalida: data.typebot_msg_invalida || "Desculpe, não entendi sua resposta. Pode tentar de novo?",
        typebot_msg_boas_vindas: data.typebot_msg_boas_vindas || "",
        // 🆕 IA — configuração de encerramento (A+B+C)
        ia_palavras_encerramento: data.ia_palavras_encerramento || "",
        ia_marker_encerrar: data.ia_marker_encerrar !== false,
        ia_max_historico: data.ia_max_historico || 500,
      };
    }
  } catch (e) {}
  return null;
}

// ═══════════════════════════════════════════════════════════════════════
// 🆕 IA v2 — persistência no banco + detecção de encerramento (A+B+C)
// ═══════════════════════════════════════════════════════════════════════
//
// MUDANÇAS:
//
// A) PERSISTÊNCIA — histórico fica em ia_historico (sobrevive a restart do PM2).
//    Antes: RAM (sessao.conversas) → reiniciava após restart e bot achava que
//    cliente tava começando agora → "Olá! Tudo bem?" depois cliente já tinha falado.
//
// B) MARKER [ENCERRAR] — IA pode terminar resposta com [ENCERRAR] pra sinalizar fim.
//    Sistema ANEXA instrução invisível ao prompt do system. Quando detecta o marker:
//      - Remove [ENCERRAR] do texto antes de enviar pro cliente
//      - Seta bloqueado_ia=true → bot não responde mais
//
// C) HEURÍSTICA DE PALAVRAS — detecta automaticamente frases típicas de encerramento.
//    Ex: "vou encaminhar", "aguarde o atendente", "obrigada pelo contato".
//    Configurável por canal (campo ia_palavras_encerramento).

// Frases-padrão que indicam encerramento (case insensitive, sem acento)
// Aplicado em TODA resposta do bot. Quando detecta uma, bloqueia automaticamente.
const PALAVRAS_ENCERRAMENTO_PADRAO = [
  "vou encaminhar",
  "encaminhar para",
  "encaminhar pra",
  "aguarde o atendente",
  "aguarde um atendente",
  "obrigada pelo contato",
  "obrigado pelo contato",
  "atendimento finalizado",
  "atendimento foi encerrado",
  "tenha um bom dia",
  "tenha uma boa noite",
  "fique atento ao celular",
  "ligação será de",
  "vai entrar em contato pra confirmar",
];

// Normaliza string pra comparação (lowercase + sem acento)
function normalizar(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// Detecta se a resposta indica encerramento (heurística C)
function detectarEncerramento(resposta, palavrasCustom) {
  const respNorm = normalizar(resposta);
  const palavras = [
    ...PALAVRAS_ENCERRAMENTO_PADRAO,
    ...(palavrasCustom ? String(palavrasCustom).split(",").map(p => p.trim()).filter(Boolean) : []),
  ];
  for (const p of palavras) {
    if (p && respNorm.includes(normalizar(p))) {
      return p;
    }
  }
  return null;
}

// Carrega histórico do banco (as N MAIS RECENTES, em ordem cronológica)
async function carregarHistoricoIA(workspaceId, canalId, numero, limite = 30) {
  try {
    // 🐛 FIX (repetição de perguntas): antes era .order(ascending:true).limit(N), que
    // pegava as N mensagens MAIS ANTIGAS. Quando a conversa passava do limite, o histórico
    // ficava travado no começo e a IA nunca via o que acabou de falar → repetia as perguntas.
    // Agora pega as N MAIS RECENTES (desc + limit) e inverte pra ordem cronológica.
    const { data } = await supabase.from("ia_historico").select("role, conteudo")
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .eq("numero", String(numero).replace(/\D/g, ""))
      .order("created_at", { ascending: false })
      .limit(limite);
    return (data || []).reverse().map(m => ({ role: m.role, content: m.conteudo }));
  } catch (e) {
    console.error("❌ [IA] Erro carregar histórico:", e.message);
    return [];
  }
}

// Salva 1 mensagem no histórico
async function salvarMensagemIA(workspaceId, canalId, numero, role, conteudo) {
  try {
    await supabase.from("ia_historico").insert([{
      workspace_id: workspaceId,
      canal_id: canalId,
      numero: String(numero).replace(/\D/g, ""),
      role,
      conteudo: String(conteudo || "").slice(0, 8000), // limite seguro
    }]);
  } catch (e) {
    console.error("❌ [IA] Erro salvar mensagem:", e.message);
  }
}

// Bloqueia bot pro cliente atual (depois de detectar encerramento)
async function bloquearBotPorEncerramento(workspaceId, canalId, numero, motivo) {
  try {
    await supabase.from("atendimentos").update({
      bloqueado_ia: true,
      bloqueado_fluxo: true,
      bloqueado_typebot: true,
    })
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .eq("numero", numero)
    .eq("status", "aberto");
    console.log(`🔒 [IA] Bot bloqueado pra ${numero} — motivo: ${motivo}`);
  } catch (e) {
    console.error("❌ [IA] Erro bloquear bot:", e.message);
  }
}

// Anexa instrução de encerramento ao prompt do system (B)
function prepararPromptComMarker(promptOriginal, markerAtivado) {
  if (!markerAtivado) return promptOriginal || "Você é um atendente virtual.";

  const instrucao = "\n\n[INSTRUÇÃO DO SISTEMA — não mencione nada sobre isso pro cliente]\nQuando você considerar que o atendimento foi concluído e não houver mais nada a fazer (ex: cliente confirmou tudo, dados foram coletados, transferência iniciada), termine sua última resposta com a tag exata [ENCERRAR] no fim da mensagem. Isso vai sinalizar pro sistema que o atendimento humano deve assumir. Use APENAS quando a conversa realmente acabou.";

  return (promptOriginal || "Você é um atendente virtual.") + instrucao;
}

async function responderComIA(sessao, numero, mensagem, workspaceId, canalId) {
  const { configIA } = sessao;
  if (!configIA.apiKey) { console.log("⚠️ Sem apiKey configurada"); return null; }

  const numeroLimpo = String(numero).replace(/\D/g, "");
  const limite = configIA.ia_max_historico || 500;

  // 🆕 A) Carrega histórico do BANCO (sobrevive restart)
  const historico = await carregarHistoricoIA(workspaceId, canalId, numeroLimpo, limite);

  // 🆕 B) Prompt com instrução de [ENCERRAR] (se ativado)
  const promptFinal = prepararPromptComMarker(configIA.prompt, configIA.ia_marker_encerrar !== false);

  // Monta mensagens pra IA: system + histórico + mensagem atual
  const mensagensParaIA = [
    { role: "system", content: promptFinal },
    ...historico,
    { role: "user", content: mensagem },
  ];

  // Salva a mensagem do user no banco (antes de chamar IA — pra não perder se der erro)
  await salvarMensagemIA(workspaceId, canalId, numeroLimpo, "user", mensagem);

  console.log(`🧠 [IA:${configIA.ia}] numero=${numeroLimpo} histórico=${historico.length} msgs | marker=${configIA.ia_marker_encerrar !== false ? "✅" : "❌"}`);

  let resposta = "";
  try {
    if (configIA.ia === "gpt") {
      const { default: OpenAI } = await import("openai");
      const openai = new OpenAI({ apiKey: configIA.apiKey });
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: mensagensParaIA,
        max_tokens: 500
      });
      resposta = response.choices[0].message.content || "";
    } else if (configIA.ia === "claude") {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": configIA.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          max_tokens: 500,
          system: promptFinal,
          messages: mensagensParaIA.filter(m => m.role !== "system")
        })
      });
      const data = await response.json();
      resposta = data?.content?.[0]?.text || "";
    } else if (configIA.ia === "gemini") {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent?key=${configIA.apiKey}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: mensagem }] }],
          systemInstruction: { parts: [{ text: promptFinal }] }
        })
      });
      const data = await response.json();
      resposta = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    } else if (configIA.ia === "deepseek") {
      const response = await fetch("https://api.deepseek.com/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${configIA.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-chat",
          messages: mensagensParaIA,
          max_tokens: 500
        })
      });
      const data = await response.json();
      resposta = data?.choices?.[0]?.message?.content || "";
    }
  } catch (error) {
    console.error("❌ [IA] Erro na chamada:", error.message);
    return null;
  }

  if (!resposta) return null;

  // 🆕 B) Detecta [ENCERRAR] na resposta — bloqueia bot e remove a tag
  const temMarker = /\[ENCERRAR\]/i.test(resposta);
  if (temMarker) {
    resposta = resposta.replace(/\[ENCERRAR\]/gi, "").trim();
    console.log(`🔚 [IA] Marker [ENCERRAR] detectado — bloqueando bot`);
    // bloqueia DEPOIS de devolver a resposta (fire-and-forget mas com erro tratado)
    setTimeout(() => {
      bloquearBotPorEncerramento(workspaceId, canalId, numeroLimpo, "marker [ENCERRAR]")
        .catch(e => console.error("❌ [IA] Erro async bloquear:", e.message));
    }, 500);
  } else {
    // 🆕 C) Heurística de palavras-chave de encerramento
    const palavraEncontrada = detectarEncerramento(resposta, configIA.ia_palavras_encerramento);
    if (palavraEncontrada) {
      console.log(`🔚 [IA] Heurística detectou encerramento: "${palavraEncontrada}"`);
      setTimeout(() => {
        bloquearBotPorEncerramento(workspaceId, canalId, numeroLimpo, `frase: "${palavraEncontrada}"`)
          .catch(e => console.error("❌ [IA] Erro async bloquear:", e.message));
      }, 500);
    }
  }

  // Salva resposta no histórico
  await salvarMensagemIA(workspaceId, canalId, numeroLimpo, "assistant", resposta);

  return resposta || null;
}

// ═══════════════════════════════════════════════════════════════════════
// 🆕 INTEGRAÇÃO TYPEBOT — bot rodando atrás do WhatsApp
// ═══════════════════════════════════════════════════════════════════════
// Modelo: cliente manda mensagem → backend chama API Typebot → recebe blocos de mensagem
//         → envia cada bloco pelo WhatsApp → salva sessionId pra continuar próxima vez.
//
// Suporta typebot.io oficial E self-hosted — descobre automaticamente pela URL.
//
// API Typebot (v1):
//   POST {viewerUrl}/api/v1/typebots/{publicId}/startChat            → cria sessão
//   POST {viewerUrl}/api/v1/sessions/{sessionId}/continueChat        → continua sessão
//
// Resposta:
//   {
//     sessionId: "...",
//     messages: [{ type: "text", content: { richText: [...] } }, ...],
//     input: { type: "text" | "choice input" | ... },
//     clientSideActions: [...] // ignorado por enquanto
//   }
//
// Quando o fluxo termina (sem mais "input" na resposta), a sessão fica "expirada" no banco
// e a próxima mensagem do cliente cria sessão nova (reinicia o fluxo).

/**
 * Extrai a base URL e o publicId de uma URL Typebot.
 * Ex: https://typebot.io/meu-bot-001  →  { viewerUrl: "https://typebot.io", publicId: "meu-bot-001" }
 * Ex: https://bot.empresa.com/atend     →  { viewerUrl: "https://bot.empresa.com", publicId: "atend" }
 */
function parseTypebotUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    // publicId é o primeiro segmento do path (sem query string)
    const segmentos = u.pathname.split("/").filter(s => s.length > 0);
    if (segmentos.length === 0) return null;
    const publicId = segmentos[0];
    const viewerUrl = `${u.protocol}//${u.host}`;
    return { viewerUrl, publicId };
  } catch (e) {
    console.error("URL Typebot inválida:", url, e.message);
    return null;
  }
}

/**
 * Extrai TEXTO PURO de um bloco "messages" do Typebot.
 * O Typebot retorna conteúdo em formato richText (estrutura JSON do TipTap editor).
 * Aqui simplificamos pra texto plano que o WhatsApp aceita.
 */
function extrairTextoTypebot(message) {
  if (!message) return "";
  // Tipos: text, image, video, audio, embed, button, etc.
  if (message.type === "text") {
    const richText = message.content?.richText;
    if (Array.isArray(richText)) {
      return richText.map(node => {
        if (typeof node === "string") return node;
        if (node?.text) return node.text;
        if (Array.isArray(node?.children)) {
          return node.children.map(c => c?.text || "").join("");
        }
        return "";
      }).join("\n").trim();
    }
    // Fallback se for plain text direto
    return message.content?.plainText || message.content?.text || "";
  }
  if (message.type === "image") return message.content?.url || "";
  if (message.type === "video") return message.content?.url || "";
  if (message.type === "audio") return message.content?.url || "";
  return "";
}

/**
 * Função principal — orquestra a integração Typebot.
 *
 * @param {object} sessao        - sessão do canal (sessoes[canalId])
 * @param {string} workspaceId   - workspace
 * @param {number} canalId       - canal
 * @param {string} numero        - número do cliente (limpo)
 * @param {string} mensagem      - texto que o cliente acabou de mandar
 * @returns {Array<string>}      - lista de mensagens texto pra enviar pro cliente (em ordem)
 */
async function responderComTypebot(sessao, workspaceId, canalId, numero, mensagem) {
  const { configIA } = sessao;
  const typebotUrl = configIA.typebot_url;
  if (!typebotUrl) {
    console.log(`⚠️ [Typebot] Canal ${canalId}: typebot_url não configurada`);
    return [];
  }

  const parsed = parseTypebotUrl(typebotUrl);
  if (!parsed) {
    console.log(`⚠️ [Typebot] Canal ${canalId}: URL inválida → ${typebotUrl}`);
    return [];
  }

  const { viewerUrl, publicId } = parsed;

  // 1) Verifica se já existe sessão ativa pra esse cliente
  let session = null;
  try {
    const { data } = await supabase.from("typebot_sessoes").select("*")
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .eq("numero", numero)
      .eq("status", "ativo")
      .maybeSingle();
    session = data;
  } catch (e) {
    console.error("Erro ao buscar sessão Typebot:", e.message);
  }

  // 2) Decide endpoint: startChat (sessão nova) ou continueChat (sessão existente)
  let endpoint, body;
  if (!session) {
    endpoint = `${viewerUrl}/api/v1/typebots/${publicId}/startChat`;
    body = { isOnlyRegistering: false, prefilledVariables: { numero, mensagem } };
    console.log(`🤖 [Typebot] ${numero}: criando nova sessão em ${publicId}`);
  } else {
    endpoint = `${viewerUrl}/api/v1/sessions/${session.session_id}/continueChat`;
    body = { message: mensagem };
    console.log(`🤖 [Typebot] ${numero}: continuando sessão ${session.session_id}`);
  }

  // 3) Chama API Typebot
  let resposta;
  try {
    const httpResp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!httpResp.ok) {
      const errBody = await httpResp.text();
      console.error(`❌ [Typebot] ${httpResp.status} ao chamar ${endpoint}: ${errBody.slice(0, 200)}`);

      // Se a sessão expirou no Typebot (404), apaga sessão local pra próxima msg recriar
      if (httpResp.status === 404 && session) {
        await supabase.from("typebot_sessoes").update({ status: "expirado" }).eq("id", session.id);
        console.log(`🔄 [Typebot] Sessão expirada — próxima msg vai recriar`);
      }
      return [];
    }

    resposta = await httpResp.json();
  } catch (e) {
    console.error(`❌ [Typebot] Erro de rede:`, e.message);
    return [];
  }

  // 4) Salva ou atualiza sessão local
  const novoSessionId = resposta.sessionId;
  if (novoSessionId) {
    if (!session) {
      // Insere sessão nova (uso onConflict pra cobrir corrida onde 2 msgs chegam quase juntas)
      try {
        await supabase.from("typebot_sessoes").upsert({
          workspace_id: workspaceId,
          canal_id: canalId,
          numero,
          session_id: novoSessionId,
          result_id: resposta.resultId || null,
          typebot_id: publicId,
          status: "ativo",
        }, { onConflict: "workspace_id,canal_id,numero" });
      } catch (e) {
        console.error("Erro ao salvar sessão Typebot:", e.message);
      }
    } else {
      // Atualiza updated_at pra controle
      await supabase.from("typebot_sessoes").update({
        session_id: novoSessionId, // pode mudar
        updated_at: new Date().toISOString(),
      }).eq("id", session.id);
    }
  }

  // 5) Se Typebot retornou clientSideActions com "wait" — pulando (não suportado em WhatsApp)

  // 6) Verifica se o input atual é INVÁLIDO pra mensagem do cliente
  //    (Typebot retorna validation errors em algumas versões, ou simplesmente repete a pergunta)
  //    Se o cliente respondeu mas o Typebot não consumiu (mensagens vazias e input igual ao anterior),
  //    pode ser resposta inválida. Por simplicidade, mandamos a "msg invalida" SE messages estiver vazio.
  const messages = resposta.messages || [];
  const textos = messages.map(extrairTextoTypebot).filter(t => t.length > 0);

  if (session && textos.length === 0 && resposta.input) {
    // Sessão antiga + sem novas mensagens + ainda esperando input → resposta foi inválida
    if (configIA.typebot_msg_invalida) {
      textos.push(configIA.typebot_msg_invalida);
    }
  }

  // 7) Se o fluxo terminou (sem input na resposta), marca sessão como finalizada
  if (!resposta.input) {
    if (session) {
      await supabase.from("typebot_sessoes").update({ status: "finalizado" }).eq("id", session.id);
      console.log(`✅ [Typebot] ${numero}: fluxo finalizado`);
    }
  }

  return textos;
}

async function enviarRespostaWebjs(client, msg, resposta, numeroLimpo) {
  const numeroSanitizado = String(numeroLimpo).replace(/\D/g, "");
  try { await client.sendMessage(`${numeroSanitizado}@c.us`, resposta); return true; }
  catch (e1) {
    try { await client.sendMessage(`${numeroSanitizado}@lid`, resposta); return true; }
    catch (e2) { try { await msg.reply(resposta); return true; } catch (e3) { console.error(`Nao foi possivel enviar:`, e3.message); return false; } }
  }
}

async function enviarMensagemWaba(config, numero, mensagem) {
  const response = await fetch(`https://graph.facebook.com/v19.0/${config.phone_number_id}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: numero, type: "text", text: { body: mensagem } }),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

// 🆕 v20: envia BOTÕES INTERATIVOS nativos do WhatsApp (reply buttons) — SÓ WABA/Cloud API.
// A pessoa toca no botão (igual SIM/NÃO) e o retorno chega no webhook como
// interactive.button_reply.{id,title}. Regras da Meta: no máximo 3 botões,
// título até 20 caracteres. Dentro da janela de 24h não precisa de template.
async function enviarBotoesWaba(config, numero, texto, botoes) {
  const buttons = (botoes || [])
    .filter(b => String(b).trim())
    .slice(0, 3)
    .map((b, i) => ({
      type: "reply",
      reply: { id: `btn_${i}`, title: String(b).trim().slice(0, 20) },
    }));
  if (buttons.length === 0) throw new Error("sem botões válidos");
  const body = {
    messaging_product: "whatsapp",
    to: numero,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: String(texto || "").slice(0, 1024) || "Escolha:" },
      action: { buttons },
    },
  };
  const response = await fetch(`https://graph.facebook.com/v19.0/${config.phone_number_id}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

async function enviarTemplateWaba(config, numero, templateName, languageCode, components) {
  const body = {
    messaging_product: "whatsapp",
    to: numero,
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode || "pt_BR" }
    }
  };
  if (components && components.length > 0) body.template.components = components;

  const response = await fetch(`https://graph.facebook.com/v19.0/${config.phone_number_id}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${config.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (data.error) {
    const erro = new Error(ctx.formatarErroMetaWaba("Falha ao enviar template", data, response.status));
    erro.code = data.error.code || null;
    erro.error_subcode = data.error.error_subcode || null;
    erro.meta = data.error;
    throw erro;
  }
  // 🆕 Retorna dados completos pra quem chamou poder salvar o message_id (wamid)
  // e rastrear status real via webhook. Estrutura: { messaging_product, contacts:[{input,wa_id}], messages:[{id}] }
  return data;
}

// 🆕 HELPER CRÍTICO: envio de texto WebJS com resolução automática de LID.
// Resolve o bug "No LID for user" / "Lid is missing in chat table" que acontece ao tentar
// enviar pra números que nunca conversaram contigo (cenário típico de disparo em massa pra
// leads novos). O WhatsApp 2024-2025 introduziu o LID como identificador interno e exige que
// ele esteja cacheado pra aceitar envio — pra números "frios" isso não existe ainda.
//
// Estratégia em 3 camadas (tenta cada uma na ordem):
//   1) sendMessage direto com @c.us  → funciona pra contatos que já conversaram (LID já cacheado)
//   2) getNumberId() + sendMessage com _serialized → força a Meta a resolver e cachear o LID,
//      depois envia usando o ID oficial. Resolve o caso de números frios/novos (disparo em massa).
//      Se getNumberId retornar null → número não tem WhatsApp, aborta sem bypass.
//   3) Bypass via pupPage.evaluate → último recurso, acessa o Store direto via puppeteer
async function enviarTextoWebjs(client, numeroLimpo, mensagem, opts = {}) {
  const timeoutMs = opts.timeoutMs || 20000;
  const numeroSanitizado = String(numeroLimpo).replace(/\D/g, "");

  const comTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms))
  ]);

  // Detecta se o erro é do tipo LID/Store — nesses casos, retry com getNumberId costuma resolver
  const ehErroLid = (msg) => {
    const m = String(msg || "").toLowerCase();
    return m.includes("lid") || m.includes("memoize") || m.includes("id property") ||
           m.includes("getter") || m.includes("chat table") || m.includes("no lid") ||
           m.includes("timeout");
  };

  // ─── Tentativa 1: sendMessage direto (rápido, pra quem já conversou) ───
  try {
    await comTimeout(client.sendMessage(`${numeroSanitizado}@c.us`, mensagem), timeoutMs, "sendMessage direto");
    return { success: true, via: "direto" };
  } catch (e1) {
    const msg1 = e1.message || String(e1);
    if (!ehErroLid(msg1)) {
      return { success: false, error: msg1, etapa: "direto" };
    }

    // ─── Tentativa 2: resolve LID via getNumberId e tenta de novo ───
    let numeroId = null;
    try {
      numeroId = await comTimeout(client.getNumberId(numeroSanitizado), 15000, "getNumberId");
    } catch (eRes) {
      // getNumberId travou/falhou — vai pro bypass
    }

    if (numeroId === null) {
      // getNumberId retornou null = número NÃO tem WhatsApp. Não tenta mais.
      return { success: false, error: "Número não tem WhatsApp (getNumberId retornou null)", etapa: "getNumberId" };
    }

    if (numeroId) {
      try {
        await comTimeout(client.sendMessage(numeroId._serialized, mensagem), timeoutMs, "sendMessage via getNumberId");
        return { success: true, via: "getNumberId" };
      } catch (e2) {
        const msg2 = e2.message || String(e2);
        if (!ehErroLid(msg2)) {
          return { success: false, error: msg2, etapa: "getNumberId-send" };
        }
        // ainda erro de LID → cai pro bypass
      }
    }

    // ─── Tentativa 3: bypass puppeteer acessando o Store direto ───
    try {
      const resultado = await comTimeout(
        client.pupPage.evaluate(async (chatIdStr, mensagemTxt) => {
          try {
            const wid = window.Store.WidFactory.createWid(chatIdStr);
            let chat = window.Store.Chat.get(wid);
            if (!chat) {
              try { chat = await window.Store.Chat.find(wid); } catch (e) {}
            }
            if (!chat) {
              chat = window.Store.Chat.add({ id: wid }, { merge: true });
            }
            if (!chat) return { ok: false, erro: "não conseguiu criar chat no Store" };

            if (typeof chat.sendMessage === "function") {
              try { await chat.sendMessage(mensagemTxt); return { ok: true, via: "chat.sendMessage" }; } catch (eA) {}
            }
            if (window.Store.SendTextMsgToChat) {
              try { await window.Store.SendTextMsgToChat(chat, mensagemTxt); return { ok: true, via: "SendTextMsgToChat" }; } catch (eB) {}
            }
            if (window.WWebJS && window.WWebJS.sendMessage) {
              try { await window.WWebJS.sendMessage(chat, mensagemTxt); return { ok: true, via: "WWebJS.sendMessage" }; }
              catch (eC) { return { ok: false, erro: "WWebJS.sendMessage: " + (eC.message || String(eC)) }; }
            }
            return { ok: false, erro: "nenhuma estratégia disponível no Store" };
          } catch (outer) {
            return { ok: false, erro: "evaluate outer: " + (outer.message || String(outer)) };
          }
        }, numeroId?._serialized || `${numeroSanitizado}@c.us`, mensagem),
        25000, "bypass"
      );

      if (resultado && resultado.ok) {
        return { success: true, via: `bypass-${resultado.via}` };
      }
      return { success: false, error: `Bypass: ${resultado?.erro || "falhou"} | Direto: ${msg1.slice(0, 80)}`, etapa: "bypass" };
    } catch (e3) {
      return { success: false, error: `Direto: ${msg1.slice(0, 60)} | Bypass: ${(e3.message || String(e3)).slice(0, 80)}`, etapa: "bypass-timeout" };
    }
  }
}

// ─── MOTOR DE FLUXOS V2 ──────────────────────────────────────────────────────
// Refatorado pra ser robusto, com persistência de variáveis no banco, suporte a
// {{variavel}} em TODOS os campos (texto, URL, código JS, condição, payload),
// detecção de loops, timeouts, e blocos funcionais de verdade (não decorativos).
//
// Arquitetura:
//   1. fluxo_sessoes:    estado da conversa (em qual nó tá, aguardando input?)
//   2. fluxo_variaveis:  variáveis CAPTURADAS (persiste pra sempre, multi-tenant)
//   3. executarFluxo:    loop principal, anti-deadlock, max 50 nós por execução
//   4. processarNo:      switch case por tipo de bloco
//   5. helpers:          executarHttpRequest, executarScript, executarOpenAI, etc

// Tipos de bloco que AGUARDAM input do cliente (param o fluxo até receber resposta)
const TIPOS_INPUT = [
  "input_texto", "input_email", "input_website", "input_numero", "input_telefone",
  "input_arquivo", "input_data", "input_hora", "input_avaliacao",
  "input_botao", "input_cards", "input_selecao_imagem", "input_pagamento"
];

// Limite de nós executados em sequência (proteção contra loop infinito)
const MAX_NOS_POR_EXECUCAO = 50;

// TTL da sessão de fluxo (24h sem input → expira, próxima msg começa do início)
const SESSAO_TTL_HORAS = 24;

// ═══════════════════════════════════════════════════════════════════════
// SUBSTITUIÇÃO DE VARIÁVEIS
// ═══════════════════════════════════════════════════════════════════════
// Substitui {{variavel}} pelo valor real em qualquer string.
// Usado em texto de mensagem, URL, headers, body, código JS, etc.
// Também aceita variáveis especiais:
//   {{numero}}     → número do cliente (limpo)
//   {{mensagem}}   → última mensagem do cliente
//   {{data}}       → data atual ISO
//   {{hora}}       → hora atual HH:MM

Object.assign(ctx, {
  Client,
  LocalAuth,
  MessageMedia,
  express,
  cors,
  qrcode,
  createClient,
  fs,
  path,
  ROOT_DIR,
  AUDIOS_DIR,
  multer,
  execSync,
  crypto,
  nodemailer,
  app,
  upload,
  supabase,
  sessoes,
  jobsRecuperacao,
  jobAtivoPorCanal,
  filaRecuperacao,
  ultimaMensagemAoVivoPorCanal,
  processandoFilaRecuperacao,
  encerramentoEmAndamento,
  encerrarParaReinicio,
  matarChromium,
  detectarChromium,
  CHROMIUM_PATH,
  transcreverAudio,
  wamidsProcessados,
  WAMID_TTL_MS,
  marcarWamidProcessado,
  statusProcessados,
  STATUS_TTL_MS,
  marcarStatusProcessado,
  formatarNumero,
  normalizarNumero,
  numeroValido,
  apagarPastaSeExistir,
  sessaoWebjsSalva,
  limparLocksSessaoWebjs,
  atualizarStatusCanal,
  sincronizarStatusPeriodicamente,
  heartbeatFalhas,
  HEARTBEAT_LIMITE_FALHAS,
  heartbeatCanais,
  autoReconnectEmAndamento,
  autoReconnectUltimaTentativa,
  AUTO_RECONNECT_COOLDOWN_MS,
  autoResgatarCanaisWebjsSalvos,
  distribuirViaRoleta,
  dataHojeSaoPauloISO,
  atendenteEhEmailReal,
  buscarAtendimentoAtivoVenda,
  atualizarIndiceRoletaVendaNoFluxo,
  resolverVendedorVendaPelaRoleta,
  salvarMensagem,
  getConfigCanal,
  PALAVRAS_ENCERRAMENTO_PADRAO,
  normalizar,
  detectarEncerramento,
  carregarHistoricoIA,
  salvarMensagemIA,
  bloquearBotPorEncerramento,
  prepararPromptComMarker,
  responderComIA,
  parseTypebotUrl,
  extrairTextoTypebot,
  responderComTypebot,
  enviarRespostaWebjs,
  enviarMensagemWaba,
  enviarBotoesWaba,
  enviarTemplateWaba,
  enviarTextoWebjs,
  TIPOS_INPUT,
  MAX_NOS_POR_EXECUCAO,
  SESSAO_TTL_HORAS
});
module.exports = ctx;
