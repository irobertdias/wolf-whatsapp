"use strict";

const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const PDFKit = require("pdfkit");

const TIPO_NO = "assinatura_wolf";
const TOKEN_BYTES = 32;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_INTERVALO_MS = 60 * 1000;
const OTP_MAX_ENVIOS = 5;
const OTP_MAX_TENTATIVAS = 6;
const MAX_IMAGEM_BYTES = 3 * 1024 * 1024;
const CONSENTIMENTO_VERSAO = "wolf-assinatura-v1";
const CONSENTIMENTO_TEXTO = "Declaro que li o documento, reconheço como válido este meio de assinatura eletrônica e autorizo a coleta da assinatura, selfie de evidência, código OTP, IP, data, hora e dados técnicos para comprovação de autoria, integridade, prevenção a fraude, execução do contrato e exercício regular de direitos, conforme a política de privacidade aplicável.";

function numeroLimpo(valor) {
  return String(valor || "").replace(/\D/g, "");
}

function hash(crypto, valor) {
  return crypto.createHash("sha256").update(valor).digest("hex");
}

function hmac(crypto, segredo, valor) {
  return crypto.createHmac("sha256", segredo).update(valor).digest("hex");
}

function compararSeguro(crypto, a, b) {
  const aa = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function substituirVariaveis(texto, variaveis) {
  return String(texto || "").replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_, chave) => {
    const valor = variaveis?.[chave];
    return valor === null || valor === undefined ? "" : String(valor);
  });
}

function proximoNoId(fluxo, noId, saidaIndex) {
  const aresta = (fluxo?.conexoes || []).find(
    item => item.de === noId && Number(item.saidaIndex || 0) === Number(saidaIndex || 0)
  );
  return aresta?.para || null;
}

function nomeSeguro(valor, fallback = "arquivo") {
  const limpo = String(valor || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[_\-.]+|[_\-.]+$/g, "")
    .slice(0, 120);
  return limpo || fallback;
}

function segredoObrigatorio() {
  const segredo = String(process.env.WOLF_SIGNATURE_SECRET || "").trim();
  if (segredo.length < 32) {
    throw new Error("WOLF_SIGNATURE_SECRET precisa ter pelo menos 32 caracteres");
  }
  return segredo;
}

function pastaAssinaturas(ctx) {
  const dir = process.env.WOLF_SIGNATURES_DIR
    || ctx.path.join(ctx.ROOT_DIR, "assinaturas");
  if (!ctx.fs.existsSync(dir)) ctx.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function pastaSessao(ctx, id) {
  const raiz = ctx.path.resolve(pastaAssinaturas(ctx));
  const destino = ctx.path.resolve(raiz, String(id));
  if (ctx.path.dirname(destino) !== raiz) throw new Error("ID de assinatura inválido");
  if (!ctx.fs.existsSync(destino)) ctx.fs.mkdirSync(destino, { recursive: true, mode: 0o700 });
  return destino;
}

function caminhoSeguro(ctx, id, arquivo) {
  const dir = pastaSessao(ctx, id);
  const destino = ctx.path.resolve(dir, nomeSeguro(arquivo));
  if (ctx.path.dirname(destino) !== ctx.path.resolve(dir)) throw new Error("Caminho inválido");
  return destino;
}

function parseDataUrl(dataUrl, tiposPermitidos) {
  const match = String(dataUrl || "").match(/^data:([^;,]+);base64,([a-zA-Z0-9+/=\r\n]+)$/);
  if (!match || !tiposPermitidos.includes(match[1])) throw new Error("Imagem inválida");
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > MAX_IMAGEM_BYTES) throw new Error("Imagem vazia ou maior que 3 MB");
  return { mime: match[1], buffer };
}

function extrairIp(req) {
  const segredoEsperado = String(process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
  const segredoRecebido = String(req.headers["x-wolf-signature-proxy"] || "");
  const proxyConfiavel = segredoEsperado.length >= 32 && segredoRecebido === segredoEsperado;
  const origem = proxyConfiavel
    ? req.headers["x-wolf-client-ip"]
    : (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "");
  const ip = String(origem || "").split(",")[0].trim();
  return /^[0-9a-fA-F:.]{3,80}$/.test(ip) ? ip : "não disponível";
}

function validarTokenFormato(token) {
  return /^[a-zA-Z0-9_-]{40,100}$/.test(String(token || ""));
}

async function buscarPorToken(ctx, token) {
  if (!validarTokenFormato(token)) return null;
  const tokenHash = hash(ctx.crypto, token);
  const { data, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .select("*").eq("token_hash", tokenHash).maybeSingle();
  if (error) throw error;
  return data || null;
}

function sessaoDisponivel(row) {
  if (!row) throw Object.assign(new Error("Link de assinatura inválido"), { statusCode: 404 });
  if (row.status === "concluida") return;
  if (row.status !== "pendente") {
    throw Object.assign(new Error(`Assinatura ${row.status}`), { statusCode: 410 });
  }
  if (Date.parse(row.expira_em) <= Date.now()) {
    throw Object.assign(new Error("Link de assinatura expirado"), { statusCode: 410 });
  }
}

async function obterCanal(ctx, workspaceId, canalId) {
  const validacao = await ctx.validarCanalDoWorkspace(canalId, workspaceId);
  if (!validacao?.ok) throw new Error(validacao?.motivo || "Canal não pertence ao workspace");
  let sessao = ctx.sessoes[canalId];
  if (sessao) return sessao;
  const config = await ctx.getConfigCanal(canalId);
  if (!config) throw new Error("Canal não encontrado");
  if (config.tipo === "waba") {
    ctx.criarSessaoWaba(config);
    sessao = ctx.sessoes[canalId];
  } else if (config.tipo === "webjs" && ctx.sessaoWebjsSalva(canalId)) {
    ctx.criarSessaoWebjs(config);
    sessao = ctx.sessoes[canalId];
    for (let i = 0; i < 30 && sessao?.status !== "conectado"; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  if (!sessao) throw new Error("Canal não conectado");
  return sessao;
}

async function enviarTexto(ctx, row, mensagem, de = "bot") {
  const sessao = await obterCanal(ctx, row.workspace_id, Number(row.canal_id));
  const numero = numeroLimpo(row.numero);
  let providerMessageId = null;
  if (sessao.tipo === "waba") {
    const resposta = await ctx.enviarMensagemWaba(sessao.configIA, numero, mensagem);
    providerMessageId = resposta?.messages?.[0]?.id || null;
  } else {
    if (!sessao.client || sessao.status !== "conectado") throw new Error("Canal WebJS desconectado");
    const resposta = await ctx.enviarTextoWebjs(sessao.client, numero, mensagem);
    if (!resposta?.success) throw new Error(resposta?.error || "Falha no envio WebJS");
    providerMessageId = resposta.messageId || null;
  }
  await ctx.salvarMensagem(
    row.workspace_id, Number(row.canal_id), null, numero, mensagem, de, "BOT", providerMessageId
  );
  return providerMessageId;
}

async function enviarPdf(ctx, row, caminho, filename, legenda) {
  const sessao = await obterCanal(ctx, row.workspace_id, Number(row.canal_id));
  const numero = numeroLimpo(row.numero);
  let providerMessageId = null;
  if (sessao.tipo === "waba") {
    const buffer = ctx.fs.readFileSync(caminho);
    const fd = new FormData();
    fd.append("messaging_product", "whatsapp");
    fd.append("type", "application/pdf");
    fd.append("file", new Blob([buffer], { type: "application/pdf" }), filename);
    const uploadResp = await fetch(
      `https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/media`,
      { method: "POST", headers: { Authorization: `Bearer ${sessao.configIA.token}` }, body: fd }
    );
    const upload = await uploadResp.json();
    if (!uploadResp.ok || !upload.id) throw new Error(upload.error?.message || "Upload WABA falhou");
    const sendResp = await fetch(
      `https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${sessao.configIA.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: numero,
          type: "document",
          document: { id: upload.id, filename, caption: legenda || undefined },
        }),
      }
    );
    const enviado = await sendResp.json();
    if (!sendResp.ok || enviado.error) throw new Error(enviado.error?.message || "Envio WABA falhou");
    providerMessageId = enviado.messages?.[0]?.id || null;
  } else {
    const media = ctx.MessageMedia.fromFilePath(caminho);
    media.filename = filename;
    const id = await sessao.client.getNumberId(numero).catch(() => null);
    const destino = id?._serialized || `${numero}@c.us`;
    const enviado = await sessao.client.sendMessage(destino, media, legenda ? { caption: legenda } : {});
    providerMessageId = enviado?.id?._serialized || null;
  }
  await ctx.salvarMensagem(
    row.workspace_id,
    Number(row.canal_id),
    null,
    numero,
    `[file:${ctx.path.basename(caminho)}]${legenda ? `\n${legenda}` : ""}`,
    "bot",
    "BOT",
    providerMessageId
  );
}

function emailValido(valor) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(valor || "").trim());
}

function escaparHtml(valor) {
  return String(valor || "").replace(/[&<>"']/g, caractere => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[caractere]);
}

function criarTransporteEmail(ctx) {
  if (!ctx.nodemailer) throw new Error("nodemailer não instalado");
  const host = String(process.env.WOLF_SIGNATURE_SMTP_HOST || process.env.SMTP_HOST || "").trim();
  const port = Number(process.env.WOLF_SIGNATURE_SMTP_PORT || process.env.SMTP_PORT || 587);
  const user = String(process.env.WOLF_SIGNATURE_SMTP_USER || process.env.SMTP_USER || "").trim();
  const pass = String(process.env.WOLF_SIGNATURE_SMTP_PASS || process.env.SMTP_PASS || "");
  if (!host || !user || !pass || !Number.isInteger(port)) {
    throw new Error("SMTP da Assinatura Wolf não configurado");
  }
  const secureConfig = String(process.env.WOLF_SIGNATURE_SMTP_SECURE || process.env.SMTP_SECURE || "").toLowerCase();
  const secure = secureConfig === "true" || secureConfig === "1" || port === 465;
  return ctx.nodemailer.createTransport({
    host, port, secure, auth: { user, pass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });
}

async function enviarEmailAssinatura(ctx, row, { link = "", caminho, filename, concluida = false }) {
  const destino = String(row.email_signatario || "").trim();
  if (!emailValido(destino)) throw new Error("E-mail do signatário não informado ou inválido");
  if (!ctx.fs.existsSync(caminho)) throw new Error("Arquivo do contrato não encontrado para envio por e-mail");
  const transport = criarTransporteEmail(ctx);
  const remetenteEmail = String(process.env.WOLF_SIGNATURE_EMAIL_FROM || process.env.WOLF_SIGNATURE_SMTP_USER || process.env.SMTP_USER || "").trim();
  const remetenteNome = String(process.env.WOLF_SIGNATURE_EMAIL_FROM_NAME || "Wolf Sign").trim();
  const nome = escaparHtml(row.nome_signatario || "Cliente");
  const linkSeguro = /^https:\/\//i.test(link) ? link : "";
  const assunto = concluida ? "Contrato assinado com sucesso" : "Seu contrato está pronto para assinatura";
  const texto = concluida
    ? `Olá, ${row.nome_signatario}. Sua assinatura foi confirmada. O contrato assinado está anexado a este e-mail.`
    : `Olá, ${row.nome_signatario}. Seu contrato está anexado. Para revisar e assinar, acesse: ${linkSeguro}`;
  const html = concluida
    ? `<div style="font-family:Arial,sans-serif;color:#101828;line-height:1.6"><h2>Assinatura confirmada</h2><p>Olá, <strong>${nome}</strong>.</p><p>Sua assinatura eletrônica foi concluída com sucesso. O contrato assinado e a trilha de evidências estão anexados a este e-mail.</p><p>Guarde este documento para seus registros.</p><hr><small>Wolf Sign · Documento protegido por hash SHA-256 e trilha de auditoria.</small></div>`
    : `<div style="font-family:Arial,sans-serif;color:#101828;line-height:1.6"><h2>Contrato disponível para assinatura</h2><p>Olá, <strong>${nome}</strong>.</p><p>Seu contrato está anexado para leitura. Para confirmar o código, tirar a selfie de evidência e assinar, utilize o botão abaixo.</p><p><a href="${escaparHtml(linkSeguro)}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:#155eef;color:white;text-decoration:none;font-weight:bold">Revisar e assinar contrato</a></p><p>Se o botão não abrir, copie este endereço: ${escaparHtml(linkSeguro)}</p><hr><small>Wolf Sign · Assinatura eletrônica segura.</small></div>`;
  const info = await transport.sendMail({
    from: `${remetenteNome} <${remetenteEmail}>`, to: destino, subject: assunto, text: texto, html,
    attachments: [{ filename: nomeSeguro(filename, concluida ? "contrato_assinado.pdf" : "contrato.pdf"), path: caminho, contentType: "application/pdf" }],
  });
  console.log(`[Assinatura Wolf] e-mail ${concluida ? "final" : "inicial"} enviado para ${destino} (${info.messageId})`);
  return info.messageId;
}

async function tentarEnviarEmailAssinatura(ctx, row, opcoes) {
  try {
    const messageId = await enviarEmailAssinatura(ctx, row, opcoes);
    return { enviado: true, messageId, erro: null };
  } catch (error) {
    console.error(`[Assinatura Wolf] falha no e-mail ${opcoes.concluida ? "final" : "inicial"}:`, error.message);
    return { enviado: false, messageId: null, erro: error.message };
  }
}

function quebrarTexto(texto, max = 92) {
  const palavras = String(texto || "").split(/\s+/);
  const linhas = [];
  let atual = "";
  for (const palavra of palavras) {
    if ((atual + " " + palavra).trim().length > max) {
      if (atual) linhas.push(atual);
      atual = palavra;
    } else {
      atual = (atual + " " + palavra).trim();
    }
  }
  if (atual) linhas.push(atual);
  return linhas;
}

async function gerarPdfAssinado(ctx, row, original, assinatura, selfie, dados) {
  const pdf = await PDFDocument.load(original);
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const assinaturaPng = await pdf.embedPng(assinatura);
  const largura = 595.28;
  const altura = 841.89;
  const agora = new Date();
  const assinaturaHash = hash(ctx.crypto, assinatura);
  const selfieHash = hash(ctx.crypto, selfie);

  const paginaAssinatura = pdf.addPage([largura, altura]);
  paginaAssinatura.drawText("TERMO DE ASSINATURA ELETRÔNICA", {
    x: 54, y: altura - 72, size: 16, font: bold, color: rgb(0.08, 0.18, 0.35),
  });
  paginaAssinatura.drawText("Documento vinculado ao contrato apresentado nas páginas anteriores.", {
    x: 54, y: altura - 100, size: 10, font: helvetica,
  });
  paginaAssinatura.drawText(`Signatário: ${row.nome_signatario}`, {
    x: 54, y: altura - 135, size: 11, font: bold,
  });
  paginaAssinatura.drawText(`CPF final: ***.***.***-${row.cpf_ultimos4 || "****"}`, {
    x: 54, y: altura - 155, size: 10, font: helvetica,
  });
  paginaAssinatura.drawText(`Data e hora: ${agora.toISOString()}`, {
    x: 54, y: altura - 175, size: 10, font: helvetica,
  });
  paginaAssinatura.drawText("Assinatura capturada:", {
    x: 54, y: altura - 220, size: 10, font: bold,
  });
  const escala = Math.min(300 / assinaturaPng.width, 120 / assinaturaPng.height);
  paginaAssinatura.drawImage(assinaturaPng, {
    x: 54,
    y: altura - 370,
    width: assinaturaPng.width * escala,
    height: assinaturaPng.height * escala,
  });
  paginaAssinatura.drawLine({
    start: { x: 54, y: altura - 380 },
    end: { x: 380, y: altura - 380 },
    thickness: 1,
    color: rgb(0.2, 0.2, 0.2),
  });
  paginaAssinatura.drawText(row.nome_signatario, {
    x: 54, y: altura - 398, size: 10, font: helvetica,
  });
  paginaAssinatura.drawText(
    "O signatário declarou ter lido o documento, confirmou sua identidade por código OTP e manifestou concordância por assinatura eletrônica.",
    { x: 54, y: altura - 455, size: 9, font: helvetica, maxWidth: 480, lineHeight: 13 }
  );

  const auditoriaBase = {
    id: row.id,
    versao: CONSENTIMENTO_VERSAO,
    contrato_hash_original: row.contrato_hash_original,
    assinatura_hash: assinaturaHash,
    selfie_hash: selfieHash,
    otp_confirmado: true,
    selfie_capturada: true,
    biometria_status: "selfie_evidencia",
    ip: dados.ip,
    user_agent: dados.userAgent,
    latitude: dados.latitude,
    longitude: dados.longitude,
    precisao: dados.precisao,
    consentimento_em: agora.toISOString(),
    assinatura_em: agora.toISOString(),
  };
  const auditoriaJson = JSON.stringify(auditoriaBase);
  const auditoriaHmac = hmac(ctx.crypto, segredoObrigatorio(), auditoriaJson);

  const paginaAuditoria = pdf.addPage([largura, altura]);
  paginaAuditoria.drawText("CERTIFICADO DE EVIDÊNCIAS - WOLF SYSTEM", {
    x: 54, y: altura - 72, size: 15, font: bold, color: rgb(0.08, 0.18, 0.35),
  });
  const evidencias = [
    `Identificador: ${row.id}`,
    `Versão do procedimento: ${CONSENTIMENTO_VERSAO}`,
    `Hash SHA-256 do contrato original: ${row.contrato_hash_original}`,
    `Hash SHA-256 da assinatura: ${assinaturaHash}`,
    `Hash SHA-256 da selfie: ${selfieHash}`,
    "Confirmação por OTP: sim",
    "Selfie de evidência capturada: sim",
    "Biometria facial validada: não (selfie preservada como evidência)",
    `Data/hora UTC: ${agora.toISOString()}`,
    `Endereço IP: ${dados.ip || "não disponível"}`,
    `Navegador/dispositivo: ${dados.userAgent || "não disponível"}`,
    `Localização: ${dados.latitude ?? "não fornecida"}, ${dados.longitude ?? "não fornecida"}`,
    `HMAC da auditoria: ${auditoriaHmac}`,
  ];
  let y = altura - 110;
  for (const item of evidencias) {
    for (const linha of quebrarTexto(item, 88)) {
      paginaAuditoria.drawText(linha, { x: 54, y, size: 8.5, font: helvetica });
      y -= 14;
    }
    y -= 5;
  }
  paginaAuditoria.drawText(
    "Este certificado registra evidências técnicas de autoria, manifestação de vontade e integridade. Não equivale a certificado ICP-Brasil nem a laudo pericial de biometria facial.",
    { x: 54, y: Math.max(70, y - 20), size: 8.5, font: helvetica, maxWidth: 480, lineHeight: 12 }
  );
  pdf.setTitle(row.contrato_nome);
  pdf.setAuthor("Wolf System");
  pdf.setSubject("Contrato com assinatura eletrônica e trilha de auditoria");
  pdf.setModificationDate(agora);
  const bytes = Buffer.from(await pdf.save({ useObjectStreams: false }));
  return { bytes, assinaturaHash, selfieHash, auditoriaBase, auditoriaHmac };
}

async function criarSessaoAssinatura(ctx, params) {
  const { runtime, fluxo, no, variaveis } = params;
  const dados = no.dados || {};
  const segredo = segredoObrigatorio();
  void segredo;
  const arquivo = ctx.path.basename(String(variaveis[dados.variavel_arquivo || "contrato_arquivo"] || ""));
  if (!arquivo) throw new Error("Contrato não encontrado na variável configurada");
  const origem = ctx.path.resolve(ctx.AUDIOS_DIR, arquivo);
  if (ctx.path.dirname(origem) !== ctx.path.resolve(ctx.AUDIOS_DIR) || !ctx.fs.existsSync(origem)) {
    throw new Error("Arquivo original do contrato não encontrado");
  }
  const original = ctx.fs.readFileSync(origem);
  if (!original.length || original.length > 25 * 1024 * 1024) throw new Error("Contrato inválido ou maior que 25 MB");
  const baseUrl = String(dados.url_publica || process.env.WOLF_SIGNATURE_PUBLIC_URL || "")
    .trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(baseUrl)) throw new Error("Configure uma URL pública HTTPS para a assinatura Wolf");
  const token = ctx.crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const expiraHoras = Math.max(1, Math.min(168, Number(dados.expira_horas || 48)));
  const expiraEm = new Date(Date.now() + expiraHoras * 60 * 60 * 1000).toISOString();
  const nome = substituirVariaveis(dados.nome_signatario || "{{nome}}", variaveis).trim();
  if (!nome) throw new Error("Nome do signatário não informado");
  const cpf = numeroLimpo(variaveis[dados.variavel_cpf || "cpf"]);
  const emailSignatario = String(variaveis[dados.variavel_email || "email"] || "").trim();
  if (!emailValido(emailSignatario)) throw new Error("E-mail do signatário não informado ou inválido");
  const sessaoFluxo = await ctx.buscarSessaoFluxo(runtime.workspaceId, runtime.canalId, runtime.numero);
  const insert = {
    workspace_id: runtime.workspaceId,
    canal_id: Number(runtime.canalId),
    numero: numeroLimpo(runtime.numero),
    fluxo_id: fluxo.id,
    fluxo_sessao_id: sessaoFluxo?.id || null,
    no_id: no.id,
    token_hash: hash(ctx.crypto, token),
    nome_signatario: nome,
    cpf_ultimos4: cpf.slice(-4) || null,
    email_signatario: emailSignatario,
    contrato_nome: nomeSeguro(substituirVariaveis(dados.nome_documento || arquivo, variaveis), "contrato.pdf"),
    contrato_arquivo_original: "original.pdf",
    contrato_hash_original: hash(ctx.crypto, original),
    selfie_capturada: false,
    exigir_localizacao: dados.exigir_localizacao === true,
    biometria_status: "nao_verificada",
    expira_em: expiraEm,
  };
  const { data: row, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .insert(insert).select("*").single();
  if (error) throw error;
  const destino = caminhoSeguro(ctx, row.id, "original.pdf");
  ctx.fs.writeFileSync(destino, original, { mode: 0o600 });
  const link = `${baseUrl}/assinar/${token}`;
  let whatsappDocumentoEnviado = true;
  let erroWhatsappDocumento = null;
  try {
    await enviarPdf(ctx, row, destino, row.contrato_nome, "📄 Contrato para leitura. O link seguro para assinatura será enviado em seguida.");
  } catch (error) {
    whatsappDocumentoEnviado = false;
    erroWhatsappDocumento = error.message;
    console.error("[Assinatura Wolf] falha ao enviar contrato inicial no WhatsApp:", error.message);
  }
  const email = await tentarEnviarEmailAssinatura(ctx, row, { link, caminho: destino, filename: row.contrato_nome, concluida: false });
  return { row, token, link, email_enviado: email.enviado, erro_email: email.erro, whatsapp_documento_enviado: whatsappDocumentoEnviado, erro_whatsapp_documento: erroWhatsappDocumento };
}

async function criarEnvelopeAssinaturaFluxo(ctx, params) {
  if (typeof ctx.criarEnvelopeAssinaturaWolf !== "function") {
    throw new Error("Conector de assinatura bilateral não foi carregado");
  }
  const { runtime, fluxo, no, variaveis } = params;
  const dados = no.dados || {};
  const arquivo = ctx.path.basename(String(variaveis[dados.variavel_arquivo || "contrato_arquivo"] || ""));
  if (!arquivo) throw new Error("Contrato não encontrado na variável configurada");
  const origem = ctx.path.resolve(ctx.AUDIOS_DIR, arquivo);
  if (ctx.path.dirname(origem) !== ctx.path.resolve(ctx.AUDIOS_DIR) || !ctx.fs.existsSync(origem)) {
    throw new Error("Arquivo original do contrato não encontrado");
  }
  const original = ctx.fs.readFileSync(origem);
  if (!original.length || original.length > 10 * 1024 * 1024) throw new Error("Contrato inválido ou maior que 10 MB");
  const representanteId = substituirVariaveis(dados.representante_id || "", variaveis).trim();
  if (!representanteId) throw new Error("Escolha o representante da empresa no bloco Assinatura Wolf");
  const nome = substituirVariaveis(dados.nome_signatario || "{{nome}}", variaveis).trim();
  const cpf = numeroLimpo(variaveis[dados.variavel_cpf || "cpf"]);
  const email = String(variaveis[dados.variavel_email || "email"] || "").trim();
  const sessaoFluxo = await ctx.buscarSessaoFluxo(runtime.workspaceId, runtime.canalId, runtime.numero);
  return ctx.criarEnvelopeAssinaturaWolf({
    workspace_id: runtime.workspaceId,
    canal_id: Number(runtime.canalId),
    numero: numeroLimpo(runtime.numero),
    nome_signatario: nome,
    cpf,
    email_signatario: email,
    representante_id: representanteId,
    titulo: substituirVariaveis(dados.titulo_documento || dados.nome_documento || "Contrato", variaveis).replace(/\.pdf$/i, ""),
    pdf_base64: original.toString("base64"),
    expira_horas: Number(dados.expira_horas || 48),
    exigir_localizacao: dados.exigir_localizacao === true,
    proposta_id: variaveis[dados.variavel_proposta || "proposta_id"] || null,
    criado_por: `fluxo:${fluxo.id}`,
  }, {
    fluxoId: fluxo.id,
    fluxoSessaoId: sessaoFluxo?.id || null,
    noId: no.id,
  });
}
async function solicitarOtp(ctx, row) {
  sessaoDisponivel(row);
  const agora = Date.now();
  if (row.otp_enviado_em && agora - Date.parse(row.otp_enviado_em) < OTP_INTERVALO_MS) {
    throw Object.assign(new Error("Aguarde um minuto antes de solicitar outro código"), { statusCode: 429 });
  }
  if (Number(row.otp_envios || 0) >= OTP_MAX_ENVIOS) {
    throw Object.assign(new Error("Limite de códigos atingido"), { statusCode: 429 });
  }
  const codigo = String(ctx.crypto.randomInt(100000, 1000000));
  const segredo = segredoObrigatorio();
  const codigoHash = hmac(ctx.crypto, segredo, `${row.id}:${codigo}`);
  const patch = {
    otp_hash: codigoHash,
    otp_expira_em: new Date(agora + OTP_TTL_MS).toISOString(),
    otp_enviado_em: new Date(agora).toISOString(),
    otp_envios: Number(row.otp_envios || 0) + 1,
    otp_tentativas: 0,
    updated_at: new Date().toISOString(),
  };
  const { error } = await ctx.supabase.from("assinatura_wolf_sessoes").update(patch).eq("id", row.id);
  if (error) throw error;
  await enviarTexto(
    ctx,
    row,
    `🔐 Código de confirmação da assinatura Wolf: *${codigo}*\n\nEle expira em 10 minutos. Não compartilhe este código.`
  );
}

async function validarOtp(ctx, row, codigo) {
  if (!/^\d{6}$/.test(String(codigo || ""))) throw new Error("Informe o código de 6 dígitos");
  if (!row.otp_hash || !row.otp_expira_em || Date.parse(row.otp_expira_em) <= Date.now()) {
    throw new Error("Código expirado. Solicite um novo código.");
  }
  const tentativas = Number(row.otp_tentativas || 0) + 1;
  await ctx.supabase.from("assinatura_wolf_sessoes")
    .update({ otp_tentativas: tentativas, updated_at: new Date().toISOString() }).eq("id", row.id);
  if (tentativas > OTP_MAX_TENTATIVAS) throw new Error("Limite de tentativas do código atingido");
  const calculado = hmac(ctx.crypto, segredoObrigatorio(), `${row.id}:${codigo}`);
  if (!compararSeguro(ctx.crypto, calculado, row.otp_hash)) throw new Error("Código de confirmação incorreto");
}

async function retomarFluxo(ctx, row) {
  const fnEnviar = async mensagem => enviarTexto(ctx, row, mensagem);
  await ctx.executarFluxo(
    row.workspace_id,
    Number(row.canal_id),
    row.numero,
    "__assinatura_wolf_concluida__",
    fnEnviar,
    row.fluxo_id,
    { canalTipo: (await obterCanal(ctx, row.workspace_id, Number(row.canal_id))).tipo }
  );
}

async function concluir(ctx, row, req) {
  sessaoDisponivel(row);
  const body = req.body || {};
  if (body.aceite_contrato !== true || body.aceite_assinatura_eletronica !== true || body.aceite_selfie !== true) {
    throw new Error("Todos os consentimentos obrigatórios precisam ser aceitos");
  }
  await validarOtp(ctx, row, body.otp);
  const assinatura = parseDataUrl(body.assinatura, ["image/png"]).buffer;
  const selfie = parseDataUrl(body.selfie, ["image/jpeg", "image/png"]).buffer;
  const originalPath = caminhoSeguro(ctx, row.id, row.contrato_arquivo_original);
  if (!ctx.fs.existsSync(originalPath)) throw new Error("Contrato original não encontrado");
  const original = ctx.fs.readFileSync(originalPath);
  if (hash(ctx.crypto, original) !== row.contrato_hash_original) {
    throw new Error("Integridade do contrato original não confere");
  }
  const dados = {
    ip: extrairIp(req),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 500),
    latitude: Number.isFinite(Number(body.latitude)) ? Number(body.latitude) : null,
    longitude: Number.isFinite(Number(body.longitude)) ? Number(body.longitude) : null,
    precisao: Number.isFinite(Number(body.precisao)) ? Number(body.precisao) : null,
  };
  const final = await gerarPdfAssinado(ctx, row, original, assinatura, selfie, dados);
  const finalPath = caminhoSeguro(ctx, row.id, "contrato-assinado.pdf");
  const signaturePath = caminhoSeguro(ctx, row.id, "assinatura.png");
  const selfiePath = caminhoSeguro(ctx, row.id, "selfie.jpg");
  ctx.fs.writeFileSync(finalPath, final.bytes, { mode: 0o600 });
  ctx.fs.writeFileSync(signaturePath, assinatura, { mode: 0o600 });
  ctx.fs.writeFileSync(selfiePath, selfie, { mode: 0o600 });
  const agora = new Date().toISOString();
  const patch = {
    status: "concluida",
    contrato_arquivo_assinado: "contrato-assinado.pdf",
    contrato_hash_assinado: hash(ctx.crypto, final.bytes),
    assinatura_hash: final.assinaturaHash,
    selfie_hash: final.selfieHash,
    selfie_capturada: true,
    biometria_status: "selfie_evidencia",
    otp_confirmado_em: agora,
    consentimento_versao: CONSENTIMENTO_VERSAO,
    consentimento_texto: CONSENTIMENTO_TEXTO,
    consentimento_em: agora,
    assinatura_em: agora,
    ip_assinatura: dados.ip,
    user_agent: dados.userAgent,
    latitude: dados.latitude,
    longitude: dados.longitude,
    precisao_localizacao: dados.precisao,
    auditoria: final.auditoriaBase,
    auditoria_hmac: final.auditoriaHmac,
    concluida_em: agora,
    updated_at: agora,
  };
  const { data: atualizada, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update(patch).eq("id", row.id).eq("status", "pendente").select("id").maybeSingle();
  if (error) throw error;
  if (!atualizada) throw new Error("A assinatura já foi processada");
  const nomeFinal = nomeSeguro(`contrato_assinado_${row.nome_signatario}.pdf`, "contrato_assinado.pdf");
  setImmediate(async () => {
    try {
      await enviarPdf(ctx, row, finalPath, nomeFinal, "✅ Contrato assinado eletronicamente. Guarde este arquivo.");
    } catch (error) {
      console.error("[Assinatura Wolf] assinatura concluída; falha ao devolver PDF:", error.message);
    }
    await tentarEnviarEmailAssinatura(ctx, row, { caminho: finalPath, filename: nomeFinal, concluida: true });
    if (row.fluxo_id) {
      try {
        await retomarFluxo(ctx, { ...row, ...patch });
      } catch (error) {
        console.error("[Assinatura Wolf] erro ao retomar fluxo:", error.message);
      }
    }
  });
  return { status: "concluida", hash: patch.contrato_hash_assinado };
}

function proxyAssinaturaValido(req) {
  const esperado = String(process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
  const recebido = String(req.headers["x-wolf-signature-proxy"] || "");
  return esperado.length >= 32 && recebido === esperado;
}
async function moduloContratosLiberado(ctx, workspaceId) {
  const { data: workspace, error: wsError } = await ctx.supabase.from("workspaces")
    .select("owner_email").eq("username", String(workspaceId || "")).maybeSingle();
  if (wsError) throw wsError;
  const ownerEmail = String(workspace?.owner_email || "").toLowerCase();
  if (ownerEmail === "robert.dias@live.com") return true;
  if (!ownerEmail) return false;
  const { data: cadastro, error } = await ctx.supabase.from("cadastros")
    .select("modulo_contratos_assinaturas").ilike("email", ownerEmail).maybeSingle();
  if (error) throw error;
  return cadastro?.modulo_contratos_assinaturas === true;
}

function gerarContratoManualPdf(dados) {
  return new Promise((resolve, reject) => {
    const doc = new PDFKit({ size: "A4", margins: { top: 58, right: 58, bottom: 58, left: 58 }, info: {
      Title: String(dados.titulo || "Contrato"), Author: "Wolf System", Subject: "Contrato criado pelo módulo Contratos e Assinaturas",
    }});
    const partes = [];
    doc.on("data", parte => partes.push(parte));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#17345e").text(String(dados.titulo || "CONTRATO").slice(0, 160), { align: "center" });
    doc.moveDown(1.5);
    doc.font("Helvetica").fontSize(10.5).fillColor("#111827").text(String(dados.conteudo || ""), { align: "justify", lineGap: 3 });
    doc.moveDown(3);
    doc.text("____________________________________________", { align: "center" });
    doc.font("Helvetica-Bold").text(String(dados.nome_signatario || "Contratante"), { align: "center" });
    if (dados.cpf) doc.font("Helvetica").fontSize(9).text(`CPF: ${String(dados.cpf)}`, { align: "center" });
    doc.end();
  });
}

async function criarSessaoManual(ctx, body) {
  const workspaceId = String(body.workspace_id || "").trim();
  const canalId = Number(body.canal_id);
  const numero = numeroLimpo(body.numero);
  const nome = String(body.nome_signatario || "").trim().slice(0, 180);
  const cpf = numeroLimpo(body.cpf);
  const titulo = String(body.titulo || "Contrato").trim().slice(0, 160);
  if (!workspaceId || !Number.isInteger(canalId) || canalId <= 0) throw new Error("Workspace e canal são obrigatórios");
  if (numero.length < 10 || numero.length > 15) throw new Error("Telefone do signatário inválido");
  if (nome.length < 3) throw new Error("Nome do signatário inválido");
  if (!(await moduloContratosLiberado(ctx, workspaceId))) {
    throw Object.assign(new Error("Módulo Contratos e Assinaturas não liberado para este workspace"), { statusCode: 403 });
  }
  const canal = await ctx.validarCanalDoWorkspace(canalId, workspaceId);
  if (!canal?.ok) throw new Error(canal?.motivo || "Canal não pertence ao workspace");
  let original;
  const pdfBase64 = String(body.pdf_base64 || "").replace(/^data:application\/pdf;base64,/i, "");
  if (pdfBase64) {
    original = Buffer.from(pdfBase64, "base64");
    if (!original.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("PDF enviado é inválido");
  } else {
    const conteudo = String(body.conteudo || "").trim();
    if (conteudo.length < 30 || conteudo.length > 100000) throw new Error("O contrato deve ter entre 30 e 100.000 caracteres");
    original = await gerarContratoManualPdf({ titulo, conteudo, nome_signatario: nome, cpf });
  }
  if (!original.length || original.length > 10 * 1024 * 1024) throw new Error("Contrato vazio ou maior que 10 MB");
  const baseUrl = String(process.env.WOLF_SIGNATURE_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(baseUrl)) throw new Error("WOLF_SIGNATURE_PUBLIC_URL não configurada");
  const token = ctx.crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const expiraHoras = Math.max(1, Math.min(168, Number(body.expira_horas || 48)));
  const emailSignatario = String(body.email_signatario || "").trim().slice(0, 200);
  if (!emailValido(emailSignatario)) throw new Error("E-mail do signatário não informado ou inválido");
  const insert = {
    workspace_id: workspaceId, canal_id: canalId, numero, fluxo_id: null, fluxo_sessao_id: null,
    no_id: "manual", token_hash: hash(ctx.crypto, token), status: "pendente",
    nome_signatario: nome, cpf_ultimos4: cpf.slice(-4) || null,
    email_signatario: emailSignatario,
    contrato_nome: nomeSeguro(`${titulo}.pdf`, "contrato.pdf"), contrato_arquivo_original: "original.pdf",
    contrato_hash_original: hash(ctx.crypto, original), selfie_capturada: false,
    exigir_localizacao: body.exigir_localizacao === true, biometria_status: "nao_verificada",
    expira_em: new Date(Date.now() + expiraHoras * 3600000).toISOString(),
    origem: body.proposta_id ? "crm" : "avulso", proposta_id: body.proposta_id ? Number(body.proposta_id) : null,
    criado_por: String(body.criado_por || "").trim().slice(0, 200) || null,
  };
  const { data: row, error } = await ctx.supabase.from("assinatura_wolf_sessoes").insert(insert).select("*").single();
  if (error) throw error;
  const caminhoOriginal = caminhoSeguro(ctx, row.id, "original.pdf");
  ctx.fs.writeFileSync(caminhoOriginal, original, { mode: 0o600 });
  const link = `${baseUrl}/assinar/${token}`;
  const mensagem = String(body.mensagem || "Olá, {{nome}}. Seu contrato está pronto para revisão e assinatura: {{link}}")
    .replace(/\{\{nome\}\}/g, nome).replace(/\{\{link\}\}/g, link);
  let enviado = true;
  let erroEnvio = null;
  try {
    await enviarPdf(ctx, row, caminhoOriginal, row.contrato_nome, "📄 Seu contrato para leitura. O link seguro para assinatura será enviado em seguida.");
    await enviarTexto(ctx, row, mensagem);
  } catch (errorEnvio) { enviado = false; erroEnvio = errorEnvio.message; }
  const email = await tentarEnviarEmailAssinatura(ctx, row, { link, caminho: caminhoOriginal, filename: row.contrato_nome, concluida: false });
  return { row, link, enviado, erro_envio: erroEnvio, email_enviado: email.enviado, erro_email: email.erro };
}
async function buscarContratoAdmin(ctx, id, workspaceId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || "")) || !workspaceId) {
    throw Object.assign(new Error("Contrato inválido"), { statusCode: 400 });
  }
  if (!(await moduloContratosLiberado(ctx, workspaceId))) {
    throw Object.assign(new Error("Módulo Contratos e Assinaturas não liberado para este workspace"), { statusCode: 403 });
  }
  const { data: row, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .select("*").eq("id", id).eq("workspace_id", workspaceId).maybeSingle();
  if (error) throw error;
  if (!row) throw Object.assign(new Error("Contrato não encontrado"), { statusCode: 404 });
  return row;
}

async function reenviarContratoAdmin(ctx, id, body) {
  const workspaceId = String(body.workspace_id || "").trim();
  const row = await buscarContratoAdmin(ctx, id, workspaceId);
  if (row.status === "concluida") {
    if (!row.contrato_arquivo_assinado) throw new Error("PDF assinado não encontrado");
    const caminho = caminhoSeguro(ctx, row.id, row.contrato_arquivo_assinado);
    if (!ctx.fs.existsSync(caminho)) throw new Error("PDF assinado não encontrado");
    const filename = nomeSeguro(`contrato_assinado_${row.nome_signatario}.pdf`, "contrato_assinado.pdf");
    let enviado = true; let erroEnvio = null;
    try { await enviarPdf(ctx, row, caminho, filename, "✅ Reenvio do seu contrato assinado eletronicamente."); }
    catch (error) { enviado = false; erroEnvio = error.message; }
    const email = await tentarEnviarEmailAssinatura(ctx, row, { caminho, filename, concluida: true });
    return { row, link: null, enviado, erro_envio: erroEnvio, email_enviado: email.enviado, erro_email: email.erro };
  }
  const original = caminhoSeguro(ctx, row.id, row.contrato_arquivo_original || "original.pdf");
  if (!ctx.fs.existsSync(original)) throw new Error("PDF original não encontrado");
  const baseUrl = String(process.env.WOLF_SIGNATURE_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(baseUrl)) throw new Error("WOLF_SIGNATURE_PUBLIC_URL não configurada");
  const token = ctx.crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const expiraHoras = Math.max(1, Math.min(168, Number(body.expira_horas || 48)));
  const agora = new Date().toISOString();
  const patch = {
    token_hash: hash(ctx.crypto, token), status: "pendente",
    expira_em: new Date(Date.now() + expiraHoras * 3600000).toISOString(),
    otp_hash: null, otp_expira_em: null, otp_tentativas: 0, otp_enviado_em: null, updated_at: agora,
  };
  const { data: atualizada, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update(patch).eq("id", row.id).eq("workspace_id", workspaceId).select("*").single();
  if (error) throw error;
  const link = `${baseUrl}/assinar/${token}`;
  const mensagem = String(body.mensagem || "Olá, {{nome}}. Estou reenviando seu contrato. Revise e assine pelo link seguro: {{link}}")
    .replace(/\{\{nome\}\}/g, atualizada.nome_signatario).replace(/\{\{link\}\}/g, link);
  let enviado = true; let erroEnvio = null;
  try {
    await enviarPdf(ctx, atualizada, original, atualizada.contrato_nome, "📄 Reenvio do contrato para leitura.");
    await enviarTexto(ctx, atualizada, mensagem);
  } catch (errorEnvio) { enviado = false; erroEnvio = errorEnvio.message; }
  const email = await tentarEnviarEmailAssinatura(ctx, atualizada, { link, caminho: original, filename: atualizada.contrato_nome, concluida: false });
  return { row: atualizada, link, enviado, erro_envio: erroEnvio, email_enviado: email.enviado, erro_email: email.erro };
}

async function editarContratoAdmin(ctx, id, body) {
  const workspaceId = String(body.workspace_id || "").trim();
  const anterior = await buscarContratoAdmin(ctx, id, workspaceId);

  const dados = { ...body, workspace_id: workspaceId };
  if (!String(dados.pdf_base64 || "") && !String(dados.conteudo || "").trim()) {
    const caminho = caminhoSeguro(ctx, anterior.id, anterior.contrato_arquivo_original || "original.pdf");
    if (!ctx.fs.existsSync(caminho)) throw new Error("PDF original não encontrado");
    dados.pdf_base64 = ctx.fs.readFileSync(caminho).toString("base64");
  }
  if (!dados.proposta_id && anterior.proposta_id) dados.proposta_id = anterior.proposta_id;
  const criada = await criarSessaoManual(ctx, dados);
  const { error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update({ status: "revogada", updated_at: new Date().toISOString() })
    .eq("id", anterior.id).eq("workspace_id", workspaceId).neq("status", "concluida");
  if (error) throw error;
  return criada;
}
function registrarRotas(ctx) {
  const rate = new Map();
  function limitar(req, chave, maximo, janelaMs) {
    const key = `${extrairIp(req)}:${chave}`;
    const agora = Date.now();
    const item = rate.get(key);
    if (!item || agora - item.inicio > janelaMs) {
      rate.set(key, { inicio: agora, total: 1 });
      return;
    }
    item.total += 1;
    if (item.total > maximo) throw Object.assign(new Error("Muitas tentativas. Aguarde."), { statusCode: 429 });
  }
  function erro(res, error) {
    const status = Number(error.statusCode || 400);
    res.status(status >= 400 && status <= 599 ? status : 500).json({ success: false, error: error.message });
  }

  ctx.app.post("/assinaturas-wolf/admin/criar", async (req, res) => {
    try {
      if (!proxyAssinaturaValido(req)) {
        return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      }
      limitar(req, "admin-criar", 60, 60 * 60 * 1000);
      const criada = await criarSessaoManual(ctx, req.body || {});
      res.status(201).json({
        success: true, id: criada.row.id, status: criada.row.status, link: criada.link,
        enviado: criada.enviado, erro_envio: criada.erro_envio,
        email_enviado: criada.email_enviado, erro_email: criada.erro_email,
      });
    } catch (error) { erro(res, error); }
  });
  ctx.app.post("/assinaturas-wolf/admin/:id/reenviar", async (req, res) => {
    try {
      if (!proxyAssinaturaValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      limitar(req, "admin-reenviar", 120, 60 * 60 * 1000);
      const resultado = await reenviarContratoAdmin(ctx, String(req.params.id || ""), req.body || {});
      res.json({ success: true, id: resultado.row.id, status: resultado.row.status, link: resultado.link,
        enviado: resultado.enviado, erro_envio: resultado.erro_envio,
        email_enviado: resultado.email_enviado, erro_email: resultado.erro_email });
    } catch (error) { erro(res, error); }
  });
  ctx.app.post("/assinaturas-wolf/admin/:id/editar", async (req, res) => {
    try {
      if (!proxyAssinaturaValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      limitar(req, "admin-editar", 60, 60 * 60 * 1000);
      const criada = await editarContratoAdmin(ctx, String(req.params.id || ""), req.body || {});
      res.status(201).json({ success: true, id: criada.row.id, substitui_id: String(req.params.id || ""), status: criada.row.status, link: criada.link,
        enviado: criada.enviado, erro_envio: criada.erro_envio,
        email_enviado: criada.email_enviado, erro_email: criada.erro_email });
    } catch (error) { erro(res, error); }
  });  ctx.app.delete("/assinaturas-wolf/admin/:id", async (req, res) => {
    try {
      if (!proxyAssinaturaValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      limitar(req, "admin-excluir", 60, 60 * 60 * 1000);
      const workspaceId = String(req.body?.workspace_id || "").trim();
      const row = await buscarContratoAdmin(ctx, String(req.params.id || ""), workspaceId);
      if (row.status === "excluida") return res.json({ success: true, id: row.id, status: "excluida" });
      const { data: excluida, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
        .update({
          status: "excluida",
          token_hash: hash(ctx.crypto, ctx.crypto.randomBytes(TOKEN_BYTES)),
          otp_hash: null, otp_expira_em: null, otp_tentativas: 0, otp_enviado_em: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", row.id).eq("workspace_id", workspaceId).select("id,status").single();
      if (error) throw error;
const { error: signatariosError } = await ctx.supabase.from("assinatura_wolf_signatarios")
        .update({
          status: "revogada",
          token_hash: hash(ctx.crypto, ctx.crypto.randomBytes(TOKEN_BYTES)),
          otp_hash: null,
          otp_expira_em: null,
          updated_at: new Date().toISOString(),
        })
        .eq("sessao_id", row.id)
        .in("status", ["aguardando", "pendente"]);
      if (signatariosError && signatariosError.code !== "42P01") throw signatariosError;
      res.json({ success: true, id: excluida.id, status: excluida.status });
    } catch (error) { erro(res, error); }
  });
  ctx.app.get("/assinaturas-wolf/admin/:id/arquivo", async (req, res) => {
    try {
      if (!proxyAssinaturaValido(req)) {
        return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      }
      const id = String(req.params.id || "");
      const workspaceId = String(req.query.workspaceId || "").trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) || !workspaceId) {
        return res.status(400).json({ success: false, error: "Contrato inválido" });
      }
      const { data: row, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
        .select("id,workspace_id,status,contrato_nome,contrato_arquivo_assinado")
        .eq("id", id).eq("workspace_id", workspaceId).maybeSingle();
      if (error) throw error;
      if (!row) return res.status(404).json({ success: false, error: "Contrato não encontrado" });
      if (row.status !== "concluida" || !row.contrato_arquivo_assinado) {
        return res.status(409).json({ success: false, error: "Contrato ainda não foi assinado" });
      }
      const caminho = caminhoSeguro(ctx, row.id, row.contrato_arquivo_assinado);
      if (!ctx.fs.existsSync(caminho)) {
        return res.status(404).json({ success: false, error: "PDF assinado não encontrado" });
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${nomeSeguro(`assinado_${row.contrato_nome}`, "contrato_assinado.pdf")}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      ctx.fs.createReadStream(caminho).pipe(res);
    } catch (error) { erro(res, error); }
  });
  ctx.app.get("/assinaturas-wolf/:token", async (req, res) => {
    try {
      limitar(req, "meta", 60, 15 * 60 * 1000);
      const row = await buscarPorToken(ctx, req.params.token);
      sessaoDisponivel(row);
      res.json({
        success: true,
        assinatura: {
          status: row.status,
          nome: row.nome_signatario,
          cpf_ultimos4: row.cpf_ultimos4,
          documento: row.contrato_nome,
          expira_em: row.expira_em,
          exigir_selfie: true,
          exigir_otp: true,
          exigir_localizacao: row.exigir_localizacao === true,
          biometria_status: row.biometria_status,
          consentimento_versao: CONSENTIMENTO_VERSAO,
          consentimento_texto: CONSENTIMENTO_TEXTO,
        },
      });
    } catch (error) { erro(res, error); }
  });

  ctx.app.get("/assinaturas-wolf/:token/arquivo", async (req, res) => {
    try {
      limitar(req, "arquivo", 60, 15 * 60 * 1000);
      const row = await buscarPorToken(ctx, req.params.token);
      sessaoDisponivel(row);
      const caminho = caminhoSeguro(ctx, row.id, row.contrato_arquivo_original);
      if (!ctx.fs.existsSync(caminho)) return res.status(404).json({ success: false, error: "Arquivo não encontrado" });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${nomeSeguro(row.contrato_nome, "contrato.pdf")}"`);
      ctx.fs.createReadStream(caminho).pipe(res);
    } catch (error) { erro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/:token/otp", async (req, res) => {
    try {
      limitar(req, "otp", 8, 60 * 60 * 1000);
      const row = await buscarPorToken(ctx, req.params.token);
      await solicitarOtp(ctx, row);
      res.json({ success: true, message: "Código enviado pelo WhatsApp" });
    } catch (error) { erro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/:token/concluir", async (req, res) => {
    try {
      limitar(req, "concluir", 12, 60 * 60 * 1000);
      const row = await buscarPorToken(ctx, req.params.token);
      const resultado = await concluir(ctx, row, req);
      res.json({ success: true, ...resultado });
    } catch (error) { erro(res, error); }
  });
}

module.exports = function carregarAssinaturaWolf(ctx) {
  registrarRotas(ctx);
  if (!(ctx.processadoresNoExtensoes instanceof Map)) ctx.processadoresNoExtensoes = new Map();
  ctx.processadoresNoExtensoes.set(TIPO_NO, async params => {
    const { fluxo, no, variaveis, processarInput, fnEnviar, runtime } = params;
    const dados = no.dados || {};
    const saida = indice => ({ proximoNoId: proximoNoId(fluxo, no.id, indice) });
    try {
      const idAtual = String(variaveis[dados.variavel_sessao || "assinatura_wolf_id"] || "");
      if (idAtual) {
        const { data: row, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
          .select("*").eq("id", idAtual).eq("workspace_id", runtime.workspaceId).maybeSingle();
        if (error) throw error;
        if (!row) throw new Error("Sessão de assinatura não encontrada neste workspace");
        const bilateral = row.modo_assinatura === "envelope_v1";
        let signatarios = [];
        if (bilateral && typeof ctx.buscarEnvelopeAssinaturaWolf === "function") {
          const envelope = await ctx.buscarEnvelopeAssinaturaWolf(row.id, runtime.workspaceId);
          signatarios = envelope.signatarios || [];
        }
        if (row.status === "concluida") {
          variaveis[dados.variavel_resultado || "assinatura_confirmada"] = "sim";
          variaveis.assinatura_tipo = bilateral ? "eletronica_wolf_bilateral" : "eletronica_wolf";
          variaveis.assinatura_biometria_status = row.biometria_status;
          variaveis.assinatura_hash_documento = row.contrato_hash_assinado;
          variaveis.assinatura_auditoria_id = row.id;
          variaveis.contrato_assinado_arquivo = row.contrato_arquivo_assinado;
          if (bilateral) {
            const empresa = signatarios.find(item => item.papel === "empresa");
            const cliente = signatarios.find(item => item.papel === "cliente");
            variaveis.assinatura_empresa_confirmada = empresa?.status === "concluida" ? "sim" : "nao";
            variaveis.assinatura_cliente_confirmada = cliente?.status === "concluida" ? "sim" : "nao";
          }
          if (dados.mensagem_assinado) {
            await fnEnviar(substituirVariaveis(dados.mensagem_assinado, variaveis));
          }
          return saida(0);
        }
        if (["expirada", "recusada", "revogada", "excluida"].includes(row.status)) return saida(1);
        if (processarInput && String(params.mensagemCliente || "") !== "__assinatura_wolf_concluida__") {
          if (bilateral) {
            const empresa = signatarios.find(item => item.papel === "empresa");
            const cliente = signatarios.find(item => item.papel === "cliente");
            const mensagem = empresa?.status !== "concluida"
              ? (dados.mensagem_aguardando_empresa || "O contrato está aguardando a assinatura do representante da empresa. Assim que essa etapa for concluída, você receberá automaticamente o seu link para assinar.")
              : cliente?.status !== "concluida"
                ? (dados.mensagem_aguardando_cliente || "O contrato já foi assinado pela empresa e agora aguarda a sua assinatura no link enviado por WhatsApp e e-mail.")
                : "As assinaturas estão sendo consolidadas. Continuarei automaticamente assim que o documento final estiver pronto.";
            await fnEnviar(substituirVariaveis(mensagem, variaveis));
          } else {
            await fnEnviar("O contrato ainda aguarda sua assinatura no link enviado. Assim que concluir, continuarei automaticamente.");
          }
        }
        return { aguardarInput: true };
      }
      if (!(await moduloContratosLiberado(ctx, runtime.workspaceId))) {
        throw Object.assign(new Error("Módulo Contratos e Assinaturas não liberado para este workspace"), { statusCode: 403 });
      }
      const bilateral = dados.assinatura_bilateral === true || dados.modo_assinatura === "bilateral";
      if (bilateral) {
        const criada = await criarEnvelopeAssinaturaFluxo(ctx, params);
        variaveis[dados.variavel_sessao || "assinatura_wolf_id"] = criada.sessao.id;
        variaveis.assinatura_wolf_status = "pendente";
        variaveis.assinatura_empresa_confirmada = "nao";
        variaveis.assinatura_cliente_confirmada = "nao";
        if (dados.mensagem_aguardando_empresa) {
          await fnEnviar(substituirVariaveis(dados.mensagem_aguardando_empresa, variaveis));
        }
        if (!criada.entrega?.whatsapp_enviado) console.warn(`[Assinatura Wolf Envelope/Fluxo] sessão ${criada.sessao.id} sem WhatsApp para o representante: ${criada.entrega?.erro_whatsapp}`);
        if (!criada.entrega?.email_enviado) console.warn(`[Assinatura Wolf Envelope/Fluxo] sessão ${criada.sessao.id} sem e-mail para o representante: ${criada.entrega?.erro_email}`);
        console.log(`[Assinatura Wolf Envelope/Fluxo] sessão ${criada.sessao.id} criada para ${runtime.workspaceId}/${runtime.numero}`);
        return { aguardarInput: true };
      }
      const criada = await criarSessaoAssinatura(ctx, params);
      variaveis[dados.variavel_sessao || "assinatura_wolf_id"] = criada.row.id;
      variaveis.assinatura_wolf_status = "pendente";
      variaveis.assinatura_wolf_link = criada.link;
      const mensagem = substituirVariaveis(
        dados.mensagem_link
          || "Para assinar seu contrato com segurança, abra o link abaixo, confirme o código recebido, tire a selfie e desenhe sua assinatura:\n\n{{assinatura_wolf_link}}",
        variaveis
      );
      await fnEnviar(mensagem);
      if (!criada.whatsapp_documento_enviado) console.warn(`[Assinatura Wolf] sessão ${criada.row.id} sem PDF inicial no WhatsApp: ${criada.erro_whatsapp_documento}`);
      if (!criada.email_enviado) console.warn(`[Assinatura Wolf] sessão ${criada.row.id} criada sem e-mail: ${criada.erro_email}`);
      console.log(`[Assinatura Wolf] sessão ${criada.row.id} criada para ${runtime.workspaceId}/${runtime.numero}`);
      return { aguardarInput: true };
    } catch (error) {
      console.error("[Assinatura Wolf] erro:", error.message);
      variaveis.assinatura_wolf_erro = error.message;
      if (dados.mensagem_erro) await fnEnviar(substituirVariaveis(dados.mensagem_erro, variaveis));
      return saida(2);
    }
  });  console.log("[Assinatura Wolf] módulo isolado carregado");
  return ctx;
};

module.exports._test = {
  TIPO_NO,
  CONSENTIMENTO_VERSAO,
  CONSENTIMENTO_TEXTO,
  numeroLimpo,
  hash,
  hmac,
  compararSeguro,
  substituirVariaveis,
  proximoNoId,
  nomeSeguro,
  parseDataUrl,
  validarTokenFormato,
  gerarPdfAssinado,
};
module.exports._envelopes = {
  CONSENTIMENTO_VERSAO,
  CONSENTIMENTO_TEXTO,
  numeroLimpo,
  hash,
  hmac,
  compararSeguro,
  nomeSeguro,
  parseDataUrl,
  caminhoSeguro,
  enviarTexto,
  enviarPdf,
  tentarEnviarEmailAssinatura,
  gerarContratoManualPdf,
  gerarPdfAssinado,
  moduloContratosLiberado,
  retomarFluxo,
};