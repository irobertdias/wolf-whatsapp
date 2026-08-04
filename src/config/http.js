module.exports = function carregar_http(ctx) {
  let {
    fs,
    AUDIOS_DIR
  } = ctx;

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const crypto = require("crypto");
if (!fs.existsSync(AUDIOS_DIR)) fs.mkdirSync(AUDIOS_DIR, { recursive: true });
const app = express();
app.use(cors({ origin: "*", methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({ limit: "50mb" }));
const authInternaAtiva = String(process.env.WOLF_INTERNAL_AUTH_ENABLED || "false").toLowerCase() === "true";
const segredoInterno = String(process.env.WOLF_INTERNAL_API_SECRET || process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
function rotaPublica(req) {
  const path = String(req.path || "");
  if (path === "/webhook/meta") return true;
  if (/^\/voip\/twilio\/(twiml|status|gravacao)\//.test(path)) return true;
  return /^\/assinaturas-wolf\/(?:envelopes\/)?(?!admin\/)[^/]+(?:\/(?:arquivo|otp|concluir))?$/.test(path);
}
function segredoValido(recebido) {
  if (!segredoInterno || !recebido) return false;
  const esperado = Buffer.from(segredoInterno); const informado = Buffer.from(String(recebido));
  return esperado.length === informado.length && crypto.timingSafeEqual(esperado, informado);
}
app.use((req, res, next) => {
  if (!authInternaAtiva || req.method === "OPTIONS" || rotaPublica(req)) return next();
  const recebido = req.get("x-wolf-internal-secret") || req.get("x-wolf-signature-proxy") || "";
  if (!segredoInterno) return res.status(503).json({ success: false, error: "API interna não configurada" });
  if (!segredoValido(recebido)) return res.status(401).json({ success: false, error: "API interna não autorizada" });
  return next();
});
app.use("/audios", express.static(AUDIOS_DIR));
app.use((req,res,next)=>{res.setHeader("Cache-Control","no-store, no-cache, must-revalidate");res.setHeader("Pragma","no-cache");res.setHeader("Expires","0");next()});
const upload = multer({storage:multer.diskStorage({destination:(req,file,cb)=>cb(null,AUDIOS_DIR),filename:(req,file,cb)=>{const ext=file.originalname.split(".").pop()||"webm";cb(null,`audio_out_${Date.now()}_${Math.random().toString(36).substring(2,8)}.${ext}`)}}),limits:{fileSize:100*1024*1024}});

  Object.assign(ctx, {
    express,
    cors,
    multer,
    app,
    upload
  });
  return ctx;
};
