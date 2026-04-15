const { Client, LocalAuth } = require("whatsapp-web.js");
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

const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    headless: true,
  },
});

client.on("qr", async (qr) => {
  qrCodeAtual = await qrcode.toDataURL(qr);
  statusConexao = "aguardando_qr";
  console.log("📱 QR Code gerado! Acesse /qr para escanear");
});

client.on("ready", () => {
  statusConexao = "conectado";
  qrCodeAtual = null;
  console.log("✅ WhatsApp conectado!");
});

client.on("disconnected", () => {
  statusConexao = "desconectado";
  console.log("❌ WhatsApp desconectado!");
  client.initialize();
});

client.on("message", async (msg) => {
  if (msg.fromMe) return;
  if (msg.from === "status@broadcast") return;
  if (msg.from.includes("broadcast")) return;
  if (msg.from.includes("@g.us")) return; // ignora grupos
  
  const numero = msg.from;
  const texto = msg.body;
  if (!texto) return;

  console.log(`📩 Mensagem de ${numero}: ${texto}`);

  if (assumidos.has(numero)) {
    console.log(`👤 Vendedor já assumiu ${numero}`);
    return;
  }

  try {
    const resposta = await responderComGPT(numero, texto);
    await msg.reply(resposta);
    console.log(`🤖 GPT respondeu para ${numero}: ${resposta}`);
  } catch (error) {
    console.error("Erro ao responder:", error);
  }
});

client.initialize();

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
          <p style="color:#6b7280;font-size:12px">A página atualiza automaticamente em 30s</p>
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
    await client.sendMessage(`${numero}@c.us`, mensagem);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/status", (req, res) => {
  res.json({ 
    status: statusConexao, 
    assumidos: [...assumidos], 
    conversas_ativas: Object.keys(conversas).length 
  });
});

app.listen(process.env.PORT || 3001, () => {
  console.log(`🚀 Servidor rodando na porta ${process.env.PORT || 3001}`);
  console.log(`📱 Acesse http://localhost:3001/qr para conectar o WhatsApp`);
});