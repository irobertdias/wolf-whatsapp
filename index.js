const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require("@whiskeysockets/baileys");
const OpenAI = require("openai");
const express = require("express");
const cors = require("cors");
const qrcode = require("qrcode");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const conversas = {};
const assumidos = new Set();
let qrCodeAtual = null;
let statusConexao = "desconectado";

async function responderComGPT(numero, mensagem) {
  if (!conversas[numero]) {
    conversas[numero] = [
      {
        role: "system",
        content: process.env.OPENAI_PROMPT || "Você é um atendente virtual. Seja simpático e profissional. Responda em português brasileiro.",
      },
    ];
  }
  conversas[numero].push({ role: "user", content: mensagem });
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: conversas[numero],
    max_tokens: 500,
  });
  const resposta = response.choices[0].message.content;
  conversas[numero].push({ role: "assistant", content: resposta });
  return resposta;
}

let sock;

async function conectarWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState("auth_info");

  sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCodeAtual = await qrcode.toDataURL(qr);
      statusConexao = "aguardando_qr";
      console.log("📱 QR Code gerado! Acesse http://localhost:3001/qr para escanear");
    }

    if (connection === "close") {
      statusConexao = "desconectado";
      qrCodeAtual = null;
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        console.log("Reconectando...");
        conectarWhatsApp();
      }
    } else if (connection === "open") {
      statusConexao = "conectado";
      qrCodeAtual = null;
      console.log("✅ WhatsApp conectado!");
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;
      const numero = msg.key.remoteJid;
      const texto =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption || "";
      if (!texto) continue;
      console.log(`📩 Mensagem de ${numero}: ${texto}`);
      if (assumidos.has(numero)) continue;
      try {
        const resposta = await responderComGPT(numero, texto);
        await sock.sendMessage(numero, { text: resposta });
        console.log(`🤖 GPT respondeu: ${resposta}`);
      } catch (error) {
        console.error("Erro ao responder:", error);
      }
    }
  });
}

// Página do QR Code
app.get("/qr", (req, res) => {
  if (statusConexao === "conectado") {
    return res.send(`
      <html>
        <body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial">
          <div style="text-align:center;color:white">
            <h1 style="color:#16a34a">✅ WhatsApp Conectado!</h1>
            <p>Seu WhatsApp está conectado e funcionando.</p>
          </div>
        </body>
      </html>
    `);
  }
  if (!qrCodeAtual) {
    return res.send(`
      <html>
        <body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial">
          <div style="text-align:center;color:white">
            <h2>⏳ Gerando QR Code...</h2>
            <p>Aguarde alguns segundos e recarregue a página.</p>
            <script>setTimeout(() => location.reload(), 3000)</script>
          </div>
        </body>
      </html>
    `);
  }
  res.send(`
    <html>
      <body style="background:#0a0a0a;display:flex;align-items:center;justify-content:center;height:100vh;font-family:Arial">
        <div style="text-align:center;color:white">
          <h2 style="color:#16a34a">🐺 Wolf System — Conectar WhatsApp</h2>
          <p>Escaneie o QR Code com seu WhatsApp</p>
          <img src="${qrCodeAtual}" style="border-radius:12px;margin:20px 0" />
          <p style="color:#6b7280;font-size:12px">A página atualiza automaticamente</p>
          <script>setTimeout(() => location.reload(), 30000)</script>
        </div>
      </body>
    </html>
  `);
});

app.post("/assumir", (req, res) => {
  const { numero } = req.body;
  assumidos.add(numero);
  delete conversas[numero];
  res.json({ success: true });
});

app.post("/devolver", (req, res) => {
  const { numero } = req.body;
  assumidos.delete(numero);
  res.json({ success: true });
});

app.post("/enviar", async (req, res) => {
  const { numero, mensagem } = req.body;
  try {
    await sock.sendMessage(`${numero}@s.whatsapp.net`, { text: mensagem });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/status", (req, res) => {
  res.json({ status: statusConexao, assumidos: [...assumidos], conversas_ativas: Object.keys(conversas).length });
});

app.listen(process.env.PORT || 3001, () => {
  console.log(`🚀 Servidor rodando na porta ${process.env.PORT || 3001}`);
  console.log(`📱 Acesse http://localhost:3001/qr para conectar o WhatsApp`);
});

conectarWhatsApp();