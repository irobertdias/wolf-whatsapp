"use strict";

const base = require("./assinatura-wolf.js")._envelopes;
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const TOKEN_BYTES = 32;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_INTERVALO_MS = 60 * 1000;
const OTP_MAX_ENVIOS = 5;
const OTP_MAX_TENTATIVAS = 6;

function erroStatus(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function segredo() {
  const value = String(process.env.WOLF_SIGNATURE_SECRET || "").trim();
  if (value.length < 32) throw new Error("WOLF_SIGNATURE_SECRET precisa ter pelo menos 32 caracteres");
  return value;
}

function proxyValido(req) {
  const esperado = String(process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
  const recebido = String(req.headers["x-wolf-signature-proxy"] || "");
  return esperado.length >= 32 && recebido === esperado;
}

function emailValido(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function tokenValido(value) {
  return /^[a-zA-Z0-9_-]{40,100}$/.test(String(value || ""));
}

function cpfFinal(value) {
  return base.numeroLimpo(value).slice(-4) || null;
}

function baseUrl() {
  const value = String(process.env.WOLF_SIGNATURE_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(value)) throw new Error("WOLF_SIGNATURE_PUBLIC_URL não configurada");
  return value;
}

function chaveCriptografia(ctx) {
  return ctx.crypto.createHash("sha256").update(segredo()).digest();
}

function cifrarToken(ctx, token) {
  const iv = ctx.crypto.randomBytes(12);
  const cipher = ctx.crypto.createCipheriv("aes-256-gcm", chaveCriptografia(ctx), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map(item => item.toString("base64url")).join(".");
}

function decifrarToken(ctx, encrypted) {
  const parts = String(encrypted || "").split(".");
  if (parts.length !== 3) throw new Error("Token protegido inválido");
  const [iv, tag, payload] = parts.map(item => Buffer.from(item, "base64url"));
  const decipher = ctx.crypto.createDecipheriv("aes-256-gcm", chaveCriptografia(ctx), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
}

function extrairIp(req) {
  const segredoProxy = String(process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
  const recebido = String(req.headers["x-wolf-signature-proxy"] || "");
  const origem = segredoProxy.length >= 32 && recebido === segredoProxy
    ? req.headers["x-wolf-client-ip"]
    : (req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "");
  const ip = String(origem || "").split(",")[0].trim();
  return /^[0-9a-fA-F:.]{3,80}$/.test(ip) ? ip : "não disponível";
}

function rowEnvio(sessao, signatario) {
  return {
    ...sessao,
    numero: signatario.numero,
    nome_signatario: signatario.nome,
    cpf_ultimos4: signatario.cpf_ultimos4,
    email_signatario: signatario.email,
  };
}

function dadosPublicos(signatarios) {
  return (signatarios || []).map(item => ({
    papel: item.papel,
    ordem: item.ordem,
    nome: item.nome,
    status: item.status,
    assinatura_em: item.assinatura_em,
  }));
}

async function buscarSessao(ctx, id, workspaceId) {
  const { data, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .select("*").eq("id", id).eq("workspace_id", workspaceId).eq("modo_assinatura", "envelope_v1").maybeSingle();
  if (error) throw error;
  if (!data) throw erroStatus("Contrato com assinatura sequencial não encontrado", 404);
  return data;
}

async function buscarSignatarios(ctx, sessaoId) {
  const { data, error } = await ctx.supabase.from("assinatura_wolf_signatarios")
    .select("*").eq("sessao_id", sessaoId).order("ordem", { ascending: true });
  if (error) throw error;
  return data || [];
}

async function buscarPorToken(ctx, token) {
  if (!tokenValido(token)) return null;
  const tokenHash = base.hash(ctx.crypto, token);
  const { data: signatario, error } = await ctx.supabase.from("assinatura_wolf_signatarios")
    .select("*").eq("token_hash", tokenHash).maybeSingle();
  if (error) throw error;
  if (!signatario) return null;
  const { data: sessao, error: sessaoError } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .select("*").eq("id", signatario.sessao_id).eq("modo_assinatura", "envelope_v1").maybeSingle();
  if (sessaoError) throw sessaoError;
  if (!sessao) return null;
  return { sessao, signatario, signatarios: await buscarSignatarios(ctx, sessao.id) };
}

function validarDisponibilidade(envelope) {
  if (!envelope) throw erroStatus("Link de assinatura inválido", 404);
  const { sessao, signatario } = envelope;
  if (sessao.status === "excluida" || sessao.status === "revogada") {
    throw erroStatus("Este contrato não está mais disponível", 410);
  }
  if (signatario.status === "concluida") return;
  if (signatario.status === "aguardando") {
    throw erroStatus("Aguardando a assinatura do participante anterior", 409);
  }
  if (signatario.status !== "pendente") throw erroStatus(`Assinatura ${signatario.status}`, 410);
  if (Date.parse(sessao.expira_em) <= Date.now()) throw erroStatus("Link de assinatura expirado", 410);
}

async function obterEmpresaRepresentante(ctx, workspaceId, representanteId) {
  const { data: representante, error } = await ctx.supabase.from("assinatura_wolf_representantes")
    .select("*").eq("id", representanteId).eq("workspace_id", workspaceId).eq("ativo", true).maybeSingle();
  if (error) throw error;
  if (!representante) throw erroStatus("Representante da empresa não encontrado", 404);
  const { data: empresa, error: empresaError } = await ctx.supabase.from("assinatura_wolf_empresas")
    .select("*").eq("id", representante.empresa_id).eq("workspace_id", workspaceId).eq("ativa", true).maybeSingle();
  if (empresaError) throw empresaError;
  if (!empresa) throw erroStatus("Cadastro jurídico do workspace não encontrado", 404);
  return { empresa, representante };
}

async function carregarOriginal(ctx, sessao, intermediario = false) {
  const arquivo = intermediario
    ? sessao.contrato_arquivo_intermediario
    : sessao.contrato_arquivo_original;
  if (!arquivo) throw new Error("Arquivo do contrato não encontrado");
  const caminho = base.caminhoSeguro(ctx, sessao.id, arquivo);
  if (!ctx.fs.existsSync(caminho)) throw new Error("Arquivo do contrato não encontrado");
  return { caminho, buffer: ctx.fs.readFileSync(caminho) };
}

async function prepararPdf(body) {
  const pdfBase64 = String(body.pdf_base64 || "").replace(/^data:application\/pdf;base64,/i, "");
  if (pdfBase64) {
    const original = Buffer.from(pdfBase64, "base64");
    if (!original.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("PDF enviado é inválido");
    return original;
  }
  const conteudo = String(body.conteudo || "").trim();
  if (conteudo.length < 30 || conteudo.length > 100000) {
    throw new Error("O contrato deve ter entre 30 e 100.000 caracteres");
  }
  return base.gerarContratoManualPdf({
    titulo: String(body.titulo || "Contrato").trim().slice(0, 160),
    conteudo,
    nome_signatario: String(body.nome_signatario || "").trim(),
    cpf: base.numeroLimpo(body.cpf),
  });
}

async function enviarConvite(ctx, sessao, signatario, token, caminho, primeiroEnvio = true) {
  const link = `${baseUrl()}/assinar/${token}`;
  const row = rowEnvio(sessao, signatario);
  const papel = signatario.papel === "empresa" ? "representante da empresa" : "cliente";
  const mensagemPadrao = signatario.papel === "empresa"
    ? "Olá, {{nome}}. Você foi indicado como representante da empresa neste contrato. Revise e assine pelo link seguro: {{link}}"
    : "Olá, {{nome}}. A empresa já assinou o contrato. Agora revise o documento e conclua sua assinatura pelo link seguro: {{link}}";
  const mensagem = mensagemPadrao.replace("{{nome}}", signatario.nome).replace("{{link}}", link);
  let whatsappEnviado = true;
  let erroWhatsapp = null;
  try {
    await base.enviarPdf(
      ctx, row, caminho, sessao.contrato_nome,
      primeiroEnvio ? `📄 Contrato aguardando sua assinatura como ${papel}.` : `📄 Reenvio do contrato aguardando sua assinatura como ${papel}.`
    );
    await base.enviarTexto(ctx, row, mensagem);
  } catch (error) {
    whatsappEnviado = false;
    erroWhatsapp = error.message;
  }
  const email = await base.tentarEnviarEmailAssinatura(
    ctx, row, { link, caminho, filename: sessao.contrato_nome, concluida: false }
  );
  return {
    link,
    whatsapp_enviado: whatsappEnviado,
    erro_whatsapp: erroWhatsapp,
    email_enviado: email.enviado,
    erro_email: email.erro,
  };
}

async function criarEnvelope(ctx, body, contextoFluxo = null) {
  const workspaceId = String(body.workspace_id || "").trim();
  const canalId = Number(body.canal_id);
  const numeroCliente = base.numeroLimpo(body.numero);
  const nomeCliente = String(body.nome_signatario || "").trim().slice(0, 180);
  const emailCliente = String(body.email_signatario || "").trim().slice(0, 200);
  const representanteId = String(body.representante_id || "").trim();
  if (!workspaceId || !Number.isInteger(canalId) || canalId <= 0) throw new Error("Workspace e canal são obrigatórios");
  if (numeroCliente.length < 10 || numeroCliente.length > 15) throw new Error("Telefone do cliente inválido");
  if (nomeCliente.length < 3) throw new Error("Nome do cliente inválido");
  if (!emailValido(emailCliente)) throw new Error("E-mail do cliente inválido");
  if (!representanteId) throw new Error("Escolha quem assinará pela empresa");
  if (!(await base.moduloContratosLiberado(ctx, workspaceId))) throw erroStatus("Módulo não liberado", 403);
  const canal = await ctx.validarCanalDoWorkspace(canalId, workspaceId);
  if (!canal?.ok) throw new Error(canal?.motivo || "Canal não pertence ao workspace");
  const { empresa, representante } = await obterEmpresaRepresentante(ctx, workspaceId, representanteId);
  const original = await prepararPdf(body);
  if (!original.length || original.length > 10 * 1024 * 1024) throw new Error("Contrato vazio ou maior que 10 MB");

  const tokenEmpresa = ctx.crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const tokenCliente = ctx.crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const expiraHoras = Math.max(1, Math.min(168, Number(body.expira_horas || 48)));
  const titulo = String(body.titulo || "Contrato").trim().slice(0, 160);
  const sessaoInsert = {
    workspace_id: workspaceId,
    canal_id: canalId,
    numero: numeroCliente,
    fluxo_id: contextoFluxo?.fluxoId || null,
    fluxo_sessao_id: contextoFluxo?.fluxoSessaoId || null,
    no_id: contextoFluxo?.noId || "manual-envelope",
    token_hash: base.hash(ctx.crypto, ctx.crypto.randomBytes(TOKEN_BYTES)),
    status: "pendente",
    modo_assinatura: "envelope_v1",
    nome_signatario: nomeCliente,
    cpf_ultimos4: cpfFinal(body.cpf),
    email_signatario: emailCliente,
    contrato_nome: base.nomeSeguro(`${titulo}.pdf`, "contrato.pdf"),
    contrato_arquivo_original: "original.pdf",
    contrato_hash_original: base.hash(ctx.crypto, original),
    selfie_capturada: false,
    exigir_localizacao: body.exigir_localizacao === true,
    biometria_status: "nao_verificada",
    expira_em: new Date(Date.now() + expiraHoras * 3600000).toISOString(),
    origem: body.proposta_id ? "crm" : (contextoFluxo ? "fluxo_ia" : "avulso"),
    proposta_id: body.proposta_id ? Number(body.proposta_id) : null,
    criado_por: String(body.criado_por || "").trim().slice(0, 200) || null,
  };
  const { data: sessao, error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .insert(sessaoInsert).select("*").single();
  if (error) throw error;

  const snapshot = {
    empresa_id: empresa.id,
    razao_social: empresa.razao_social,
    nome_fantasia: empresa.nome_fantasia,
    cnpj: empresa.cnpj,
    endereco_completo: empresa.endereco_completo,
    email: empresa.email,
    telefone: empresa.telefone,
    representante_id: representante.id,
    representante_nome: representante.nome,
    representante_cpf_final: cpfFinal(representante.cpf),
    representante_cargo: representante.cargo,
  };
  const signatariosInsert = [
    {
      sessao_id: sessao.id, workspace_id: workspaceId, papel: "empresa", ordem: 1,
      nome: representante.nome, cpf_ultimos4: cpfFinal(representante.cpf),
      email: representante.email, numero: base.numeroLimpo(representante.numero),
      empresa_snapshot: snapshot, token_hash: base.hash(ctx.crypto, tokenEmpresa),
      token_cifrado: cifrarToken(ctx, tokenEmpresa), status: "pendente",
    },
    {
      sessao_id: sessao.id, workspace_id: workspaceId, papel: "cliente", ordem: 2,
      nome: nomeCliente, cpf_ultimos4: cpfFinal(body.cpf), email: emailCliente,
      numero: numeroCliente, empresa_snapshot: snapshot,
      token_hash: base.hash(ctx.crypto, tokenCliente),
      token_cifrado: cifrarToken(ctx, tokenCliente), status: "aguardando",
    },
  ];
  const { data: signatarios, error: signatariosError } = await ctx.supabase
    .from("assinatura_wolf_signatarios").insert(signatariosInsert).select("*");
  if (signatariosError) {
    await ctx.supabase.from("assinatura_wolf_sessoes").delete().eq("id", sessao.id);
    throw signatariosError;
  }
  const caminho = base.caminhoSeguro(ctx, sessao.id, "original.pdf");
  ctx.fs.writeFileSync(caminho, original, { mode: 0o600 });
  const empresaSigner = signatarios.find(item => item.papel === "empresa");
  const entrega = await enviarConvite(ctx, sessao, empresaSigner, tokenEmpresa, caminho, true);
  return { sessao, signatarios, entrega };
}

async function solicitarOtp(ctx, envelope) {
  validarDisponibilidade(envelope);
  const row = envelope.signatario;
  if (row.status === "concluida") throw erroStatus("Esta assinatura já foi concluída", 409);
  const agora = Date.now();
  if (row.otp_enviado_em && agora - Date.parse(row.otp_enviado_em) < OTP_INTERVALO_MS) {
    throw erroStatus("Aguarde um minuto antes de solicitar outro código", 429);
  }
  if (Number(row.otp_envios || 0) >= OTP_MAX_ENVIOS) throw erroStatus("Limite de códigos atingido", 429);
  const codigo = String(ctx.crypto.randomInt(100000, 1000000));
  const patch = {
    otp_hash: base.hmac(ctx.crypto, segredo(), `${row.id}:${codigo}`),
    otp_expira_em: new Date(agora + OTP_TTL_MS).toISOString(),
    otp_enviado_em: new Date(agora).toISOString(),
    otp_envios: Number(row.otp_envios || 0) + 1,
    otp_tentativas: 0,
    updated_at: new Date().toISOString(),
  };
  const { error } = await ctx.supabase.from("assinatura_wolf_signatarios").update(patch).eq("id", row.id);
  if (error) throw error;
  await base.enviarTexto(
    ctx, rowEnvio(envelope.sessao, row),
    `🔐 Seu código de confirmação Wolf Sign é ${codigo}. Ele expira em 10 minutos. Não compartilhe este código.`
  );
}

async function validarOtp(ctx, signatario, codigo) {
  if (!/^\d{6}$/.test(String(codigo || ""))) throw new Error("Código inválido");
  if (!signatario.otp_hash || Date.parse(signatario.otp_expira_em) <= Date.now()) {
    throw erroStatus("Código expirado. Solicite um novo.", 410);
  }
  if (Number(signatario.otp_tentativas || 0) >= OTP_MAX_TENTATIVAS) {
    throw erroStatus("Limite de tentativas atingido", 429);
  }
  const recebido = base.hmac(ctx.crypto, segredo(), `${signatario.id}:${codigo}`);
  if (!base.compararSeguro(ctx.crypto, recebido, signatario.otp_hash)) {
    await ctx.supabase.from("assinatura_wolf_signatarios")
      .update({ otp_tentativas: Number(signatario.otp_tentativas || 0) + 1 })
      .eq("id", signatario.id);
    throw new Error("Código incorreto");
  }
}

function dadosEvidencia(req) {
  const body = req.body || {};
  return {
    ip: extrairIp(req),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 500),
    latitude: Number.isFinite(Number(body.latitude)) ? Number(body.latitude) : null,
    longitude: Number.isFinite(Number(body.longitude)) ? Number(body.longitude) : null,
    precisao: Number.isFinite(Number(body.precisao)) ? Number(body.precisao) : null,
  };
}

async function anexarCertificadoEnvelope(ctx, bytes, sessao, signatarios) {
  const pdf = await PDFDocument.load(bytes);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([595.28, 841.89]);
  const height = 841.89;
  const empresaSigner = signatarios.find(item => item.papel === "empresa");
  const clienteSigner = signatarios.find(item => item.papel === "cliente");
  const empresa = empresaSigner?.empresa_snapshot || clienteSigner?.empresa_snapshot || {};
  page.drawText("CERTIFICADO CONSOLIDADO DE ASSINATURAS", { x: 48, y: height - 62, size: 15, font: bold, color: rgb(0.08, 0.18, 0.35) });
  page.drawText("Envelope Wolf Sign com assinatura sequencial das duas partes", { x: 48, y: height - 84, size: 9.5, font: regular });
  const linhas = [
    `Envelope: ${sessao.id}`,
    `Documento original SHA-256: ${sessao.contrato_hash_original}`,
    `Empresa: ${empresa.razao_social || "não informada"}`,
    `CNPJ: ${empresa.cnpj || "não informado"}`,
    `Representante: ${empresaSigner?.nome || "não informado"}`,
    `Cargo: ${empresa.representante_cargo || "não informado"}`,
    `CPF do representante (final): ${empresaSigner?.cpf_ultimos4 || "****"}`,
    `Assinatura da empresa em UTC: ${empresaSigner?.assinatura_em || "não concluída"}`,
    `Hash da assinatura da empresa: ${empresaSigner?.assinatura_hash || "não disponível"}`,
    `HMAC da auditoria da empresa: ${empresaSigner?.auditoria_hmac || "não disponível"}`,
    `Cliente: ${clienteSigner?.nome || sessao.nome_signatario}`,
    `CPF do cliente (final): ${clienteSigner?.cpf_ultimos4 || "****"}`,
    `Assinatura do cliente em UTC: ${clienteSigner?.assinatura_em || "não concluída"}`,
    `Hash da assinatura do cliente: ${clienteSigner?.assinatura_hash || "não disponível"}`,
    `HMAC da auditoria do cliente: ${clienteSigner?.auditoria_hmac || "não disponível"}`,
    "Ordem executada: 1. representante da empresa; 2. cliente.",
    "Ambas as partes confirmaram identidade por OTP, selfie de evidência e assinatura eletrônica.",
  ];
  let y = height - 120;
  for (const linha of linhas) {
    const partes = String(linha).match(/.{1,88}(?:\s|$)|.{1,88}/g) || [linha];
    for (const parte of partes) {
      page.drawText(parte.trim(), { x: 48, y, size: 8.5, font: regular });
      y -= 13;
    }
    y -= 5;
  }
  page.drawText("Este certificado integra o documento e registra a manifestação de vontade das duas partes.", { x: 48, y: Math.max(58, y - 10), size: 8.5, font: bold, maxWidth: 490 });
  return Buffer.from(await pdf.save());
}
async function concluir(ctx, envelope, req) {
  validarDisponibilidade(envelope);
  const body = req.body || {};
  if (body.aceite_contrato !== true || body.aceite_assinatura_eletronica !== true || body.aceite_selfie !== true) {
    throw new Error("Todos os consentimentos obrigatórios precisam ser aceitos");
  }
  await validarOtp(ctx, envelope.signatario, body.otp);
  const assinatura = base.parseDataUrl(body.assinatura, ["image/png"]).buffer;
  const selfie = base.parseDataUrl(body.selfie, ["image/jpeg", "image/png"]).buffer;
  const dados = dadosEvidencia(req);
  const sessao = envelope.sessao;
  const signer = envelope.signatario;
  const entrada = await carregarOriginal(ctx, sessao, signer.papel === "cliente");
  const virtual = {
    ...rowEnvio(sessao, signer),
    id: signer.id,
    contrato_hash_original: base.hash(ctx.crypto, entrada.buffer),
  };
  const pdf = await base.gerarPdfAssinado(ctx, virtual, entrada.buffer, assinatura, selfie, dados);
  const prefixo = signer.papel === "empresa" ? "empresa" : "cliente";
  const assinaturaArquivo = `assinatura-${prefixo}.png`;
  const selfieArquivo = `selfie-${prefixo}.jpg`;
  ctx.fs.writeFileSync(base.caminhoSeguro(ctx, sessao.id, assinaturaArquivo), assinatura, { mode: 0o600 });
  ctx.fs.writeFileSync(base.caminhoSeguro(ctx, sessao.id, selfieArquivo), selfie, { mode: 0o600 });
  const agora = new Date().toISOString();
  const signerPatch = {
    status: "concluida",
    assinatura_arquivo: assinaturaArquivo,
    assinatura_hash: pdf.assinaturaHash,
    selfie_arquivo: selfieArquivo,
    selfie_hash: pdf.selfieHash,
    biometria_status: "selfie_evidencia",
    consentimento_em: agora,
    assinatura_em: agora,
    ip_assinatura: dados.ip,
    user_agent: dados.userAgent,
    latitude: dados.latitude,
    longitude: dados.longitude,
    precisao_localizacao: dados.precisao,
    auditoria: pdf.auditoriaBase,
    auditoria_hmac: pdf.auditoriaHmac,
    otp_hash: null,
    updated_at: agora,
  };
  const { data: atualizada, error } = await ctx.supabase.from("assinatura_wolf_signatarios")
    .update(signerPatch).eq("id", signer.id).eq("status", "pendente").select("id").maybeSingle();
  if (error) throw error;
  if (!atualizada) throw new Error("A assinatura já foi processada");

  if (signer.papel === "empresa") {
    const intermediario = "contrato-assinado-empresa.pdf";
    const caminhoIntermediario = base.caminhoSeguro(ctx, sessao.id, intermediario);
    ctx.fs.writeFileSync(caminhoIntermediario, pdf.bytes, { mode: 0o600 });
    const cliente = envelope.signatarios.find(item => item.papel === "cliente");
    const { error: sessaoError } = await ctx.supabase.from("assinatura_wolf_sessoes")
      .update({ contrato_arquivo_intermediario: intermediario, updated_at: agora }).eq("id", sessao.id);
    if (sessaoError) throw sessaoError;
    const { data: clienteAtivo, error: clienteError } = await ctx.supabase.from("assinatura_wolf_signatarios")
      .update({ status: "pendente", updated_at: agora }).eq("id", cliente.id).eq("status", "aguardando").select("*").single();
    if (clienteError) throw clienteError;
    const tokenCliente = decifrarToken(ctx, clienteAtivo.token_cifrado);
    const entrega = await enviarConvite(ctx, { ...sessao, contrato_arquivo_intermediario: intermediario }, clienteAtivo, tokenCliente, caminhoIntermediario, true);
    return { status: "aguardando_cliente", etapa_concluida: "empresa", entrega };
  }

  const finalArquivo = "contrato-assinado.pdf";
  const signatariosConcluidos = await buscarSignatarios(ctx, sessao.id);
  const finalBytes = await anexarCertificadoEnvelope(ctx, pdf.bytes, sessao, signatariosConcluidos);
  const finalPath = base.caminhoSeguro(ctx, sessao.id, finalArquivo);
  ctx.fs.writeFileSync(finalPath, finalBytes, { mode: 0o600 });
  const patchSessao = {
    status: "concluida",
    contrato_arquivo_assinado: finalArquivo,
    contrato_hash_assinado: base.hash(ctx.crypto, finalBytes),
    assinatura_hash: pdf.assinaturaHash,
    selfie_hash: pdf.selfieHash,
    selfie_capturada: true,
    biometria_status: "selfie_evidencia",
    otp_confirmado_em: agora,
    consentimento_versao: base.CONSENTIMENTO_VERSAO,
    consentimento_texto: base.CONSENTIMENTO_TEXTO,
    consentimento_em: agora,
    assinatura_em: agora,
    concluida_em: agora,
    updated_at: agora,
  };
  const { error: sessaoError } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update(patchSessao).eq("id", sessao.id).eq("status", "pendente");
  if (sessaoError) throw sessaoError;
  const nomeFinal = base.nomeSeguro(`contrato_assinado_${sessao.nome_signatario}.pdf`, "contrato_assinado.pdf");
  const signatarios = await buscarSignatarios(ctx, sessao.id);
  setImmediate(async () => {
    for (const participante of signatarios) {
      const row = rowEnvio({ ...sessao, ...patchSessao }, participante);
      try {
        await base.enviarPdf(ctx, row, finalPath, nomeFinal, "✅ Todas as assinaturas foram concluídas. Segue o contrato final.");
      } catch (error) {
        console.error(`[Assinatura Wolf Envelope] falha ao enviar PDF final para ${participante.papel}:`, error.message);
      }
      await base.tentarEnviarEmailAssinatura(ctx, row, { caminho: finalPath, filename: nomeFinal, concluida: true });
    }
    if (sessao.fluxo_id) {
      try { await base.retomarFluxo(ctx, { ...sessao, ...patchSessao }); }
      catch (error) { console.error("[Assinatura Wolf Envelope] erro ao retomar fluxo:", error.message); }
    }
  });
  return { status: "concluida", etapa_concluida: "cliente", hash: patchSessao.contrato_hash_assinado };
}

async function reenviar(ctx, id, body) {
  const workspaceId = String(body.workspace_id || "").trim();
  const sessao = await buscarSessao(ctx, id, workspaceId);
  const signatarios = await buscarSignatarios(ctx, sessao.id);
  if (sessao.status === "concluida") {
    const final = await carregarOriginal(ctx, { ...sessao, contrato_arquivo_original: sessao.contrato_arquivo_assinado });
    const filename = base.nomeSeguro(`contrato_assinado_${sessao.nome_signatario}.pdf`, "contrato_assinado.pdf");
    const entregas = [];
    for (const signer of signatarios) {
      const row = rowEnvio(sessao, signer);
      let enviado = true; let erro = null;
      try { await base.enviarPdf(ctx, row, final.caminho, filename, "✅ Reenvio do contrato final assinado."); }
      catch (sendError) { enviado = false; erro = sendError.message; }
      const email = await base.tentarEnviarEmailAssinatura(ctx, row, { caminho: final.caminho, filename, concluida: true });
      entregas.push({ papel: signer.papel, whatsapp_enviado: enviado, erro_whatsapp: erro, email_enviado: email.enviado, erro_email: email.erro });
    }
    return { sessao, signatarios, entregas };
  }
  const novaExpiracao = new Date(Date.now() + Math.max(1, Math.min(168, Number(body.expira_horas || 48))) * 3600000).toISOString();
  const { data: sessaoAtualizada, error: expiraError } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update({ expira_em: novaExpiracao, updated_at: new Date().toISOString() })
    .eq("id", sessao.id).eq("workspace_id", workspaceId).select("*").single();
  if (expiraError) throw expiraError;
  Object.assign(sessao, sessaoAtualizada);
  const pendente = signatarios.find(item => item.status === "pendente");
  if (!pendente) throw new Error("Nenhum participante está aguardando assinatura");
  const token = decifrarToken(ctx, pendente.token_cifrado);
  const arquivo = pendente.papel === "cliente"
    ? await carregarOriginal(ctx, sessao, true)
    : await carregarOriginal(ctx, sessao, false);
  const entrega = await enviarConvite(ctx, sessao, pendente, token, arquivo.caminho, false);
  return { sessao, signatarios, entregas: [{ papel: pendente.papel, ...entrega }] };
}

async function editarEnvelope(ctx, id, body) {
  const workspaceId = String(body.workspace_id || "").trim();
  const anterior = await buscarSessao(ctx, id, workspaceId);
  const dados = { ...body, workspace_id: workspaceId };
  if (!String(dados.pdf_base64 || "") && !String(dados.conteudo || "").trim()) {
    const original = await carregarOriginal(ctx, anterior, false);
    dados.pdf_base64 = original.buffer.toString("base64");
  }
  if (!dados.proposta_id && anterior.proposta_id) dados.proposta_id = anterior.proposta_id;
  const criada = await criarEnvelope(ctx, dados);
  const agora = new Date().toISOString();
  const { error } = await ctx.supabase.from("assinatura_wolf_sessoes")
    .update({ status: "revogada", updated_at: agora })
    .eq("id", anterior.id).eq("workspace_id", workspaceId).neq("status", "concluida");
  if (error) throw error;
  const { error: signerError } = await ctx.supabase.from("assinatura_wolf_signatarios")
    .update({ status: "revogada", updated_at: agora })
    .eq("sessao_id", anterior.id).in("status", ["aguardando", "pendente"]);
  if (signerError) throw signerError;
  return criada;
}
function registrarRotas(ctx) {
  function responderErro(res, error) {
    const status = Number(error.statusCode || 400);
    res.status(status >= 400 && status <= 599 ? status : 500).json({ success: false, error: error.message });
  }

  ctx.app.post("/assinaturas-wolf/envelopes/admin/criar", async (req, res) => {
    try {
      if (!proxyValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      const criada = await criarEnvelope(ctx, req.body || {});
      res.status(201).json({
        success: true,
        id: criada.sessao.id,
        status: criada.sessao.status,
        signatarios: dadosPublicos(criada.signatarios),
        entrega: criada.entrega,
      });
    } catch (error) { responderErro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/envelopes/admin/:id/reenviar", async (req, res) => {
    try {
      if (!proxyValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      const resultado = await reenviar(ctx, String(req.params.id || ""), req.body || {});
      res.json({ success: true, id: resultado.sessao.id, status: resultado.sessao.status, signatarios: dadosPublicos(resultado.signatarios), entregas: resultado.entregas });
    } catch (error) { responderErro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/envelopes/admin/:id/editar", async (req, res) => {
    try {
      if (!proxyValido(req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      const criada = await editarEnvelope(ctx, String(req.params.id || ""), req.body || {});
      res.status(201).json({
        success: true, id: criada.sessao.id, substitui_id: String(req.params.id || ""),
        status: criada.sessao.status, signatarios: dadosPublicos(criada.signatarios), entrega: criada.entrega,
      });
    } catch (error) { responderErro(res, error); }
  });
  ctx.app.get("/assinaturas-wolf/envelopes/:token", async (req, res) => {
    try {
      const envelope = await buscarPorToken(ctx, req.params.token);
      validarDisponibilidade(envelope);
      res.json({
        success: true,
        assinatura: {
          status: envelope.signatario.status,
          papel: envelope.signatario.papel,
          nome: envelope.signatario.nome,
          cpf_ultimos4: envelope.signatario.cpf_ultimos4,
          documento: envelope.sessao.contrato_nome,
          expira_em: envelope.sessao.expira_em,
          exigir_selfie: true,
          exigir_otp: true,
          exigir_localizacao: envelope.sessao.exigir_localizacao === true,
          biometria_status: envelope.signatario.biometria_status,
          consentimento_versao: base.CONSENTIMENTO_VERSAO,
          consentimento_texto: base.CONSENTIMENTO_TEXTO,
          signatarios: dadosPublicos(envelope.signatarios),
        },
      });
    } catch (error) { responderErro(res, error); }
  });

  ctx.app.get("/assinaturas-wolf/envelopes/:token/arquivo", async (req, res) => {
    try {
      const envelope = await buscarPorToken(ctx, req.params.token);
      validarDisponibilidade(envelope);
      const arquivo = envelope.signatario.papel === "cliente"
        ? await carregarOriginal(ctx, envelope.sessao, true)
        : await carregarOriginal(ctx, envelope.sessao, false);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${base.nomeSeguro(envelope.sessao.contrato_nome, "contrato.pdf")}"`);
      res.sendFile(arquivo.caminho);
    } catch (error) { responderErro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/envelopes/:token/otp", async (req, res) => {
    try {
      const envelope = await buscarPorToken(ctx, req.params.token);
      await solicitarOtp(ctx, envelope);
      res.json({ success: true, message: "Código enviado" });
    } catch (error) { responderErro(res, error); }
  });

  ctx.app.post("/assinaturas-wolf/envelopes/:token/concluir", async (req, res) => {
    try {
      const envelope = await buscarPorToken(ctx, req.params.token);
      const resultado = await concluir(ctx, envelope, req);
      res.json({ success: true, ...resultado });
    } catch (error) { responderErro(res, error); }
  });
}

module.exports = function assinaturaWolfEnvelopes(ctx) {
  registrarRotas(ctx);
  ctx.criarEnvelopeAssinaturaWolf = (body, contextoFluxo) => criarEnvelope(ctx, body, contextoFluxo);
  ctx.buscarEnvelopeAssinaturaWolf = async (id, workspaceId) => {
    const sessao = await buscarSessao(ctx, id, workspaceId);
    return { sessao, signatarios: await buscarSignatarios(ctx, sessao.id) };
  };
  console.log("[Assinatura Wolf Envelope] assinatura sequencial empresa → cliente carregada");
  return ctx;
};

module.exports._test = {
  cifrarToken,
  decifrarToken,
  dadosPublicos,
  validarDisponibilidade,
  criarEnvelope,
};
