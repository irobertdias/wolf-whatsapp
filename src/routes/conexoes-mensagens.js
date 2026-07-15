module.exports = function carregar_conexoes_mensagens(ctx) {
  let {
    LocalAuth,
    MessageMedia,
    fs,
    path,
    ROOT_DIR,
    AUDIOS_DIR,
    multer,
    execSync,
    crypto,
    app,
    upload,
    supabase,
    sessoes,
    jobsRecuperacao,
    jobAtivoPorCanal,
    filaRecuperacao,
    ultimaMensagemAoVivoPorCanal,
    processandoFilaRecuperacao,
    matarChromium,
    formatarNumero,
    normalizarNumero,
    apagarPastaSeExistir,
    sessaoWebjsSalva,
    limparLocksSessaoWebjs,
    atualizarStatusCanal,
    distribuirViaRoleta,
    getConfigCanal,
    enviarMensagemWaba,
    enviarTemplateWaba,
    enviarTextoWebjs,
    finalizarSessaoFluxo,
    criarSessaoWebjs,
    criarSessaoWaba,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace
  } = ctx;

app.post("/configurar-ia", async (req, res) => {
  const { canalId, workspaceId, ia, apiKey, prompt, fila, modo } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  // Antes, qualquer um com canalId podia trocar prompt/apiKey de canal alheio.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    if (sessoes[canalId]) {
      sessoes[canalId].configIA = { ...sessoes[canalId].configIA, ia, apiKey, prompt, fila, modo };
      console.log(`🔄 Config canal ${canalId}: modo=${modo}`);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/canal/criar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
    if (config.tipo === "webjs") criarSessaoWebjs(config);
    else if (config.tipo === "waba") criarSessaoWaba(config);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/resetar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  // Antes, atacante podia resetar canais de outros workspaces (DoS).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const sessao = sessoes[canalId];
    if (sessao?.client) { try { await sessao.client.destroy(); } catch (e) {} }
    delete sessoes[canalId];
    matarChromium();
    apagarPastaSeExistir(path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`));
    await atualizarStatusCanal(canalId, "desconectado", "");
    await new Promise(r => setTimeout(r, 3000));
    const config = await getConfigCanal(canalId);
    if (config && config.tipo === "webjs") criarSessaoWebjs(config);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

// 🆕 ═══════════════════════════════════════════════════════════════════════
// 🆕 v4.5 — AUTO-RECUPERAÇÃO DE CHROMIUM ZUMBI
//
// Sintoma: canal WebJS deixa de responder (Runtime.callFunctionOn timed out,
//          navigating frame was detached, target closed, etc). Antes era
//          preciso SSH + curl /reconectar manualmente. Agora os endpoints
//          de envio detectam o erro e auto-reconectam em background.


function formatarErroMetaWaba(etapa, data, httpStatus) {
  const err = data?.error || {};
  const partes = [
    etapa,
    err.error_user_title,
    err.error_user_msg,
    err.title,
    err.message || "Erro desconhecido da Meta",
    err.error_data?.details,
    err.code ? `code=${err.code}` : null,
    err.type ? `type=${err.type}` : null,
    err.error_subcode ? `subcode=${err.error_subcode}` : null,
    err.fbtrace_id ? `fbtrace_id=${err.fbtrace_id}` : null,
    httpStatus ? `http=${httpStatus}` : null,
  ].filter(Boolean).map(parte => String(parte).trim()).filter(Boolean);
  return [...new Set(partes)].join(" | ");
}

function ehErroChromiumZumbi(erro) {
  const msg = ((erro && erro.message) || String(erro || "")).toLowerCase();
  return msg.includes("runtime.callfunctionon") ||
         msg.includes("protocoltimeout") ||
         msg.includes("navigating frame was detached") ||
         msg.includes("target closed") ||
         msg.includes("execution context was destroyed") ||
         msg.includes("session closed") ||
         msg.includes("protocol error");
}

// Reconecta um canal WebJS internamente (sem precisar de request HTTP).
// Preserva LocalAuth — não pede QR de novo se a sessão tá no disco.
// Retorna { ok, mensagem }. Aguarda até 20s pelo "conectado".
async function reconectarCanalSilencioso(canalId, motivo = "auto-recuperação") {
  console.log(`🆘 [auto-reconectar] Canal ${canalId}: ${motivo}`);
  try {
    const sessao = sessoes[canalId];
    if (sessao && sessao.client) {
      try { await sessao.client.destroy(); } catch (e) { /* chromium morto, segue */ }
    }
    delete sessoes[canalId];
    try { await atualizarStatusCanal(canalId, "desconectado", ""); } catch (e) {}
    await new Promise(r => setTimeout(r, 2000));
    limparLocksSessaoWebjs(canalId, "auto-reconectar");

    const config = await getConfigCanal(canalId);
    if (!config) return { ok: false, mensagem: "canal não encontrado" };
    if (config.tipo !== "webjs") return { ok: false, mensagem: "auto-reconectar só funciona pra WebJS" };
    if (!sessaoWebjsSalva(canalId)) return { ok: false, mensagem: "sem sessão salva no disco (precisa QR)" };

    criarSessaoWebjs(config);
    // Aguarda até 20s pelo "conectado"
    let conectou = false;
    for (let i = 0; i < 40; i++) {
      const s = sessoes[canalId];
      if (s && s.status === "conectado") { conectou = true; break; }
      await new Promise(r => setTimeout(r, 500));
    }
    if (conectou) {
      console.log(`✅ [auto-reconectar] Canal ${canalId}: recuperado`);
      return { ok: true, mensagem: "canal recuperado" };
    } else {
      console.log(`⚠️ [auto-reconectar] Canal ${canalId}: não conectou em 20s (segue em background)`);
      return { ok: false, mensagem: "canal reconectando ainda — tente em ~30s" };
    }
  } catch (e) {
    console.error(`❌ [auto-reconectar] Canal ${canalId}:`, e.message);
    return { ok: false, mensagem: e.message };
  }
}

// ─── RECUPERAÇÃO DE CONVERSAS EM SEGUNDO PLANO ───────────────────────────────

const esperarRecuperacao = ms => new Promise(resolve => setTimeout(resolve, ms));

function comTimeoutRecuperacao(promise, ms, descricao) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${descricao} excedeu ${Math.round(ms / 1000)} segundos`)), ms);
    Promise.resolve(promise).then(
      valor => { clearTimeout(timer); resolve(valor); },
      erro => { clearTimeout(timer); reject(erro); }
    );
  });
}

function periodoRecuperacao(body = {}) {
  const agora = Date.now();
  let inicioMs;
  let fimMs;

  if (body.inicio || body.fim) {
    inicioMs = new Date(body.inicio).getTime();
    fimMs = new Date(body.fim).getTime();
  } else {
    const horas = Number(body.horas || 24);
    if (!Number.isFinite(horas) || horas < 1 || horas > 168) {
      throw new Error("O período deve ficar entre 1 hora e 7 dias");
    }
    fimMs = agora;
    inicioMs = agora - horas * 60 * 60 * 1000;
  }

  if (!Number.isFinite(inicioMs) || !Number.isFinite(fimMs)) throw new Error("Data ou horário inválido");
  if (inicioMs >= fimMs) throw new Error("O início precisa ser anterior ao fim");
  if (fimMs > agora + 5 * 60 * 1000) throw new Error("O fim do período não pode estar no futuro");
  if (fimMs - inicioMs > 7 * 24 * 60 * 60 * 1000) throw new Error("O intervalo máximo é de 7 dias");

  return {
    inicioMs,
    fimMs,
    inicio: new Date(inicioMs).toISOString(),
    fim: new Date(fimMs).toISOString(),
  };
}

function jobRecuperacaoPublico(job) {
  const total = Math.max(1, Number(job.totalConversas || 0));
  const percentual = job.status === "concluido"
    ? 100
    : Math.min(99, Math.round((Number(job.conversasProcessadas || 0) / total) * 100));
  return {
    id: job.id,
    canalId: job.canalId,
    status: job.status,
    etapa: job.etapa,
    inicio: job.inicio,
    fim: job.fim,
    criadoEm: job.criadoEm,
    iniciadoEm: job.iniciadoEm || null,
    finalizadoEm: job.finalizadoEm || null,
    totalConversas: job.totalConversas || 0,
    conversasProcessadas: job.conversasProcessadas || 0,
    mensagensAnalisadas: job.mensagensAnalisadas || 0,
    importadas: job.importadas || 0,
    recebidas: job.recebidas || 0,
    enviadas: job.enviadas || 0,
    duplicadas: job.duplicadas || 0,
    ignoradas: job.ignoradas || 0,
    falhas: job.falhas || 0,
    limitado: !!job.limitado,
    percentual,
    erro: job.erro || null,
    avisos: (job.avisos || []).slice(0, 5),
  };
}

async function esperarCanalSemMovimento(job, silencioMs = 8000) {
  while (true) {
    const ultima = ultimaMensagemAoVivoPorCanal.get(Number(job.canalId)) || 0;
    const restante = silencioMs - (Date.now() - ultima);
    if (restante <= 0) return;
    job.etapa = "Pausada para priorizar mensagens ao vivo";
    await esperarRecuperacao(Math.min(1500, restante));
  }
}

function idRecuperadoWebjs(canalId, mensagem) {
  const id = mensagem?.id?._serialized || mensagem?._data?.id?._serialized || null;
  return id ? `webjs:${canalId}:${id}` : null;
}

function dataRecuperadaWebjs(mensagem) {
  const segundos = Number(mensagem?.timestamp || mensagem?._data?.t || 0);
  if (!Number.isFinite(segundos) || segundos <= 0) return null;
  const data = new Date(segundos * 1000);
  return Number.isNaN(data.getTime()) ? null : data.toISOString();
}

function tipoMidiaRecuperada(conteudo) {
  const valor = String(conteudo || "").toLowerCase();
  if (valor.startsWith("[audio:") || valor.startsWith("[áudio ")) return "audio";
  if (valor.startsWith("[img:") || valor.startsWith("[imagem ") || valor.startsWith("[figurinha ")) return "imagem";
  if (valor.startsWith("[video:") || valor.startsWith("[vídeo ")) return "video";
  if (valor.startsWith("[file:") || valor.startsWith("[arquivo ")) return "arquivo";
  return null;
}

function conteudoRecuperadoLeve(mensagem) {
  const corpo = String(mensagem?.body || "").trim();
  const tipo = String(mensagem?.type || "chat").toLowerCase();
  if (mensagem?.hasMedia) {
    const rotulo = tipo === "ptt" || tipo === "audio" ? "Áudio"
      : tipo === "image" ? "Imagem"
      : tipo === "sticker" ? "Figurinha"
      : tipo === "video" ? "Vídeo"
      : "Arquivo";
    return corpo ? `[${rotulo} recebido durante a indisponibilidade]\n${corpo}` : `[${rotulo} recebido durante a indisponibilidade]`;
  }
  if (corpo) return corpo;
  if (tipo === "location") {
    const lat = mensagem?.location?.latitude;
    const lng = mensagem?.location?.longitude;
    return lat != null && lng != null ? `[Localização recebida: ${lat}, ${lng}]` : "[Localização recebida]";
  }
  if (tipo === "vcard" || tipo === "multi_vcard") return "[Contato compartilhado]";
  if (tipo === "revoked") return "[Mensagem apagada]";
  return null;
}

async function contatoRecuperadoWebjs(client, mensagem, cache = null) {
  const jid = String(mensagem?.fromMe ? mensagem?.to : mensagem?.from || "");
  if (!jid || /@g\.us|@broadcast|status@broadcast|@newsletter/i.test(jid)) return null;
  if (cache?.has(jid)) return cache.get(jid);
  let contato = null;
  try { contato = mensagem?.fromMe ? await client.getContactById(jid) : await mensagem.getContact(); } catch (e) {}
  if (!contato) { try { contato = await client.getContactById(jid); } catch (e) {} }

  let numero = contato?.number ? String(contato.number).replace(/\D/g, "") : "";
  if (!numero && contato?.id?._serialized?.endsWith("@c.us")) numero = normalizarNumero(contato.id._serialized);
  if (!numero && !jid.includes("@lid")) numero = normalizarNumero(jid);
  if (!numero || numero.length < 8 || numero.length > 15) {
    cache?.set(jid, null);
    return null;
  }
  const nome = contato?.pushname || contato?.name || contato?.shortName || mensagem?._data?.notifyName || formatarNumero(numero);
  const resultado = { numero, nome };
  cache?.set(jid, resultado);
  return resultado;
}

async function mensagensJaSalvasNoPeriodo(job) {
  const registros = [];
  const inicioBusca = new Date(job.inicioMs - 5 * 60 * 1000).toISOString();
  const fimBusca = new Date(job.fimMs + 5 * 60 * 1000).toISOString();
  for (let inicio = 0; inicio < 10000; inicio += 1000) {
    const { data, error } = await supabase.from("mensagens")
      .select("provider_message_id,numero,mensagem,de,created_at")
      .eq("workspace_id", job.workspaceId)
      .eq("canal_id", job.canalId)
      .gte("created_at", inicioBusca)
      .lte("created_at", fimBusca)
      .order("created_at", { ascending: true })
      .range(inicio, inicio + 999);
    if (error) throw error;
    registros.push(...(data || []));
    if (!data || data.length < 1000) break;
  }

  const ids = new Set();
  const porNumero = new Map();
  for (const registro of registros) {
    if (registro.provider_message_id) ids.add(registro.provider_message_id);
    const numero = String(registro.numero || "");
    if (!porNumero.has(numero)) porNumero.set(numero, []);
    porNumero.get(numero).push(registro);
  }
  return { ids, porNumero };
}

function mensagemRecuperadaJaExiste(indice, item) {
  if (item.providerMessageId && indice.ids.has(item.providerMessageId)) return true;
  const grupo = item.de === "cliente" ? "cliente" : "saida";
  const tipoMidia = tipoMidiaRecuperada(item.conteudo);
  const instante = new Date(item.createdAt).getTime();
  return (indice.porNumero.get(item.numero) || []).some(registro => {
    const grupoRegistro = registro.de === "cliente" ? "cliente" : "saida";
    if (grupoRegistro !== grupo) return false;
    if (Math.abs(new Date(registro.created_at).getTime() - instante) > 5 * 60 * 1000) return false;
    if (String(registro.mensagem || "") === item.conteudo) return true;
    return !!tipoMidia && tipoMidiaRecuperada(registro.mensagem) === tipoMidia;
  });
}

function adicionarMensagemAoIndice(indice, item) {
  if (item.providerMessageId) indice.ids.add(item.providerMessageId);
  if (!indice.porNumero.has(item.numero)) indice.porNumero.set(item.numero, []);
  indice.porNumero.get(item.numero).push({
    provider_message_id: item.providerMessageId,
    numero: item.numero,
    mensagem: item.conteudo,
    de: item.de,
    created_at: item.createdAt,
  });
}

async function atualizarAtendimentoRecuperado(job, item) {
  if (item.de !== "cliente") return;
  const { data: ativo } = await supabase.from("atendimentos")
    .select("id,updated_at")
    .eq("workspace_id", job.workspaceId)
    .eq("canal_id", job.canalId)
    .eq("numero", item.numero)
    .in("status", ["pendente", "aberto", "em_atendimento"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (ativo) {
    if (!ativo.updated_at || new Date(ativo.updated_at).getTime() <= new Date(item.createdAt).getTime()) {
      await supabase.from("atendimentos").update({ mensagem: item.conteudo, updated_at: item.createdAt }).eq("id", ativo.id);
    }
    return;
  }

  const { data: resolvido } = await supabase.from("atendimentos")
    .select("updated_at,bloqueado_ate")
    .eq("workspace_id", job.workspaceId)
    .eq("canal_id", job.canalId)
    .eq("numero", item.numero)
    .eq("status", "resolvido")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const instante = new Date(item.createdAt).getTime();
  const encerradoEm = resolvido?.updated_at ? new Date(resolvido.updated_at).getTime() : 0;
  const bloqueadoAte = resolvido?.bloqueado_ate ? new Date(resolvido.bloqueado_ate).getTime() : 0;
  if (resolvido && (encerradoEm >= instante || bloqueadoAte > instante)) return;

  let atendente = null;
  try { atendente = await distribuirViaRoleta(job.workspaceId, job.fila); } catch (e) {}
  const { error } = await supabase.from("atendimentos").insert([{
    numero: item.numero,
    nome: item.nome,
    mensagem: item.conteudo,
    status: "pendente",
    fila: job.fila || "Fila Principal",
    workspace_id: job.workspaceId,
    canal_id: job.canalId,
    atendente,
    created_at: item.createdAt,
    updated_at: item.createdAt,
  }]);
  if (error && !/duplicate|duplicad|unique/i.test(error.message || "")) throw error;
}

async function salvarRecuperada(job, item) {
  const { error } = await supabase.from("mensagens").insert([{
    numero: item.numero,
    mensagem: item.conteudo,
    de: item.de,
    workspace_id: job.workspaceId,
    canal_id: job.canalId,
    provider_message_id: item.providerMessageId,
    created_at: item.createdAt,
  }]);
  if (error) {
    if (/duplicate|duplicad|unique/i.test(error.message || "")) return false;
    throw error;
  }
  await atualizarAtendimentoRecuperado(job, item);
  return true;
}

async function processarJobRecuperacao(job) {
  const sessao = sessoes[job.canalId];
  if (!sessao || sessao.tipo !== "webjs" || sessao.status !== "conectado" || !sessao.client) {
    throw new Error("O canal foi desconectado antes da recuperação");
  }

  job.status = "processando";
  job.iniciadoEm = new Date().toISOString();
  job.etapa = "Aguardando canal ficar livre";
  await esperarCanalSemMovimento(job);

  job.etapa = "Localizando conversas recentes";
  // getChats() monta o modelo COMPLETO de todos os chats em Promise.all e pesa
  // bastante. Aqui o Chromium devolve somente id + timestamp já filtrados.
  const recentes = await comTimeoutRecuperacao(
    sessao.client.pupPage.evaluate((inicioEmSegundos) => {
      const chats = window.Store?.Chat?.getModelsArray?.() || [];
      return chats
        .map(chat => ({
          id: chat?.id?._serialized || "",
          timestamp: Number(chat?.t || 0),
          grupo: !!chat?.groupMetadata,
        }))
        .filter(chat => chat.id && !chat.grupo && chat.timestamp >= inicioEmSegundos && !/@g\.us|@broadcast|status@broadcast|@newsletter/i.test(chat.id))
        .sort((a, b) => b.timestamp - a.timestamp);
    }, Math.floor(job.inicioMs / 1000)),
    20000,
    "Leitura resumida das conversas"
  );
  if (recentes.length > 150) job.limitado = true;
  const selecionadas = recentes.slice(0, 150);
  job.totalConversas = selecionadas.length;

  job.etapa = "Comparando com o histórico do chatbot";
  const indice = await mensagensJaSalvasNoPeriodo(job);
  const limitePorConversa = job.fimMs - job.inicioMs <= 24 * 60 * 60 * 1000 ? 250 : 500;
  const contatosCache = new Map();

  for (let i = 0; i < selecionadas.length; i++) {
    const sessaoAtual = sessoes[job.canalId];
    if (!sessaoAtual || sessaoAtual.status !== "conectado" || !sessaoAtual.client) throw new Error("Canal desconectado durante a recuperação");
    await esperarCanalSemMovimento(job);
    job.etapa = `Verificando conversa ${i + 1} de ${selecionadas.length}`;

    try {
      const chat = await comTimeoutRecuperacao(
        sessaoAtual.client.getChatById(selecionadas[i].id),
        15000,
        `Abertura da conversa ${i + 1}`
      );
      if (!chat) throw new Error(`Conversa ${i + 1} não está mais disponível`);
      const mensagens = await comTimeoutRecuperacao(
        chat.fetchMessages({ limit: limitePorConversa }),
        35000,
        `Leitura da conversa ${i + 1}`
      );
      if (Array.isArray(mensagens) && mensagens.length >= limitePorConversa) {
        job.limitado = true;
      }
      const noPeriodo = (Array.isArray(mensagens) ? mensagens : [])
        .map(mensagem => ({ mensagem, createdAt: dataRecuperadaWebjs(mensagem) }))
        .filter(item => {
          const instante = item.createdAt ? new Date(item.createdAt).getTime() : 0;
          return instante >= job.inicioMs && instante <= job.fimMs;
        })
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      for (let m = 0; m < noPeriodo.length; m++) {
        job.mensagensAnalisadas++;
        const contato = await contatoRecuperadoWebjs(sessaoAtual.client, noPeriodo[m].mensagem, contatosCache);
        const conteudo = conteudoRecuperadoLeve(noPeriodo[m].mensagem);
        if (!contato || !conteudo) { job.ignoradas++; continue; }
        const item = {
          numero: contato.numero,
          nome: contato.nome,
          conteudo,
          de: noPeriodo[m].mensagem.fromMe ? "humano" : "cliente",
          createdAt: noPeriodo[m].createdAt,
          providerMessageId: idRecuperadoWebjs(job.canalId, noPeriodo[m].mensagem),
        };
        if (mensagemRecuperadaJaExiste(indice, item)) {
          job.duplicadas++;
          continue;
        }
        const inserida = await salvarRecuperada(job, item);
        if (!inserida) {
          job.duplicadas++;
          continue;
        }
        adicionarMensagemAoIndice(indice, item);
        job.importadas++;
        if (item.de === "cliente") job.recebidas++;
        else job.enviadas++;
        if ((m + 1) % 10 === 0) await esperarRecuperacao(100);
      }
    } catch (erro) {
      job.falhas++;
      if (job.avisos.length < 5) job.avisos.push(erro.message);
    }

    job.conversasProcessadas = i + 1;
    if ((i + 1) % 10 === 0) {
      console.log(`🔄 [Recuperação:${job.canalId}] ${i + 1}/${selecionadas.length} conversas | ${job.importadas} importadas`);
    }
    await esperarRecuperacao(700);
  }

  job.status = "concluido";
  job.etapa = "Recuperação concluída";
  job.finalizadoEm = new Date().toISOString();
}

async function executarFilaRecuperacao() {
  if (processandoFilaRecuperacao) return;
  processandoFilaRecuperacao = true;
  try {
    while (filaRecuperacao.length > 0) {
      const jobId = filaRecuperacao.shift();
      const job = jobsRecuperacao.get(jobId);
      if (!job || job.status !== "aguardando") continue;
      try {
        console.log(`🕘 [Recuperação:${job.canalId}] iniciando em baixa prioridade (${job.inicio} até ${job.fim})`);
        await processarJobRecuperacao(job);
        console.log(`✅ [Recuperação:${job.canalId}] ${job.importadas} importadas, ${job.duplicadas} já existentes, ${job.falhas} falhas`);
      } catch (erro) {
        job.status = "erro";
        job.etapa = "Recuperação interrompida";
        job.erro = erro.message;
        job.finalizadoEm = new Date().toISOString();
        console.error(`❌ [Recuperação:${job.canalId}]`, erro.message);
      } finally {
        jobAtivoPorCanal.delete(Number(job.canalId));
        setTimeout(() => jobsRecuperacao.delete(job.id), 60 * 60 * 1000);
        await esperarRecuperacao(1500);
      }
    }
  } finally {
    processandoFilaRecuperacao = false;
  }
}

app.post("/sincronizar-conversas", async (req, res) => {
  const { canalId, workspaceId } = req.body || {};
  if (!canalId || !workspaceId) return res.status(400).json({ success: false, error: "Canal e workspace são obrigatórios" });
  const validacao = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!validacao.ok) return res.status(403).json({ success: false, error: validacao.motivo });

  try {
    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
    if (config.tipo !== "webjs") {
      return res.status(400).json({ success: false, error: "A recuperação retroativa está disponível somente para WhatsApp Web" });
    }
    const sessao = sessoes[canalId];
    if (!sessao || sessao.status !== "conectado" || !sessao.client) {
      return res.status(409).json({ success: false, error: "Conecte o canal antes de recuperar as conversas" });
    }
    if (String(sessao.workspaceId) !== String(workspaceId)) {
      return res.status(403).json({ success: false, error: "A sessão não pertence a este workspace" });
    }

    const ativoId = jobAtivoPorCanal.get(Number(canalId));
    const ativo = ativoId ? jobsRecuperacao.get(ativoId) : null;
    if (ativo && ["aguardando", "processando"].includes(ativo.status)) {
      return res.json({ success: true, existente: true, job: jobRecuperacaoPublico(ativo) });
    }

    const periodo = periodoRecuperacao(req.body);
    const job = {
      id: crypto.randomUUID(),
      canalId: Number(canalId),
      workspaceId: String(workspaceId),
      fila: config.fila || "Fila Principal",
      ...periodo,
      status: "aguardando",
      etapa: "Na fila de recuperação",
      criadoEm: new Date().toISOString(),
      totalConversas: 0,
      conversasProcessadas: 0,
      mensagensAnalisadas: 0,
      importadas: 0,
      recebidas: 0,
      enviadas: 0,
      duplicadas: 0,
      ignoradas: 0,
      falhas: 0,
      avisos: [],
      limitado: false,
    };
    jobsRecuperacao.set(job.id, job);
    jobAtivoPorCanal.set(Number(canalId), job.id);
    filaRecuperacao.push(job.id);
    executarFilaRecuperacao().catch(erro => console.error("❌ Fila de recuperação:", erro.message));
    return res.status(202).json({ success: true, job: jobRecuperacaoPublico(job) });
  } catch (erro) {
    return res.status(400).json({ success: false, error: erro.message });
  }
});

app.get("/sincronizar-conversas/status", (req, res) => {
  const { jobId, canalId, workspaceId } = req.query || {};
  if (!workspaceId) return res.status(400).json({ success: false, error: "Workspace obrigatório" });
  const id = jobId || jobAtivoPorCanal.get(Number(canalId));
  const job = id ? jobsRecuperacao.get(String(id)) : null;
  if (!job) return res.status(404).json({ success: false, error: "Recuperação não encontrada ou já encerrada há mais de uma hora" });
  if (String(job.workspaceId) !== String(workspaceId) || (canalId && Number(job.canalId) !== Number(canalId))) {
    return res.status(403).json({ success: false, error: "Recuperação não pertence a este workspace" });
  }
  return res.json({ success: true, job: jobRecuperacaoPublico(job) });
});

// /reconectar — RECONECTA o canal SEM apagar a pasta de sessão LocalAuth.
// ═══════════════════════════════════════════════════════════════════════
// Diferença crítica em relação ao /resetar:
//
//   /resetar    → destrói cliente + APAGA pasta .wwebjs_auth/session-canal_X
//                 → usuário precisa escanear QR de novo (perdeu o login)
//                 → uso: trocar número, problema grave, sessão corrompida
//
//   /reconectar → destrói cliente atual + recria sessão Puppeteer
//                 → LocalAuth restaura o login automaticamente do disco
//                 → uso: tirar do "detached frame", reconectar após queda
//                 → SEM perder QR, SEM precisar escanear de novo!
//
// É a solução pro problema "todo restart eu perco sessões e tenho que escanear
// QR de cliente em cliente" — agora você usa /reconectar pro caso comum e
// /resetar só quando precisar mesmo trocar o número/conta WhatsApp.
app.post("/reconectar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    console.log(`🔄 [/reconectar] Canal ${canalId}: destruindo cliente atual (sessão preservada)`);
    const sessao = sessoes[canalId];
    if (sessao?.client) {
      try { await sessao.client.destroy(); } catch (e) { /* ignora — chromium pode estar morto */ }
    }
    delete sessoes[canalId];

    // ⚠️ NÃO chamamos matarChromium() agressivamente aqui — pode matar Chromium
    // de OUTROS canais que tão funcionando. Só destruímos o cliente desta sessão.
    // Se sobrar processo zumbi do canal, o LocalAuth vai detectar lock no boot
    // e gerenciar.

    await atualizarStatusCanal(canalId, "desconectado", "");

    // Pequeno delay pro Chromium fechar antes de recriar
    await new Promise(r => setTimeout(r, 2000));

    // 🆕 ═══════════════════════════════════════════════════════════════
    // LIMPA LOCKS ÓRFÃOS DO CHROMIUM
    // ═══════════════════════════════════════════════════════════════
    // Mesmo depois do client.destroy(), o Puppeteer às vezes deixa
    // arquivos de lock (Singleton*) no userDataDir. Quando vai criar
    // uma nova sessão, dá erro: "The browser is already running for X".
    // Apagar esses arquivos é seguro — se o processo ainda existisse,
    // o destroy() acima teria falhado primeiro.
    limparLocksSessaoWebjs(canalId, "/reconectar");

    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });

    if (config.tipo !== "webjs") {
      return res.status(400).json({ success: false, error: "Reconectar só funciona pra WebJS (WABA não usa sessão Chromium)" });
    }

    // Verifica se a pasta de sessão existe — sem ela, vai pedir QR mesmo
    const temSessaoSalva = sessaoWebjsSalva(canalId);
    console.log(`🔄 [/reconectar] Canal ${canalId}: sessão no disco? ${temSessaoSalva ? "SIM" : "NÃO (vai pedir QR)"}`);

    criarSessaoWebjs(config);
    console.log(`✅ [/reconectar] Canal ${canalId}: nova sessão criada (LocalAuth ${temSessaoSalva ? "restaurando login" : "aguardando QR"})`);

    res.json({
      success: true,
      sessao_salva: temSessaoSalva,
      mensagem: temSessaoSalva
        ? "Reconectando — login do WhatsApp será restaurado automaticamente"
        : "Sem sessão salva — escanear QR será necessário"
    });
  } catch (error) {
    console.error(`❌ [/reconectar] Canal ${canalId}:`, error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/desconectar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  // Antes, atacante podia desconectar WhatsApp de outros workspaces (DoS).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const sessao = sessoes[canalId];
    if (sessao?.client) {
      try { await sessao.client.logout(); console.log(`🚪 Logout canal ${canalId}`); } catch (e) {}
      try { await sessao.client.destroy(); } catch (e) {}
    }
    delete sessoes[canalId];
    apagarPastaSeExistir(path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`));
    await atualizarStatusCanal(canalId, "desconectado", "");
    console.log(`✅ Canal ${canalId} desconectado`);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get("/qr-data", async (req, res) => {
  const canalId = req.query.canalId;
  const workspaceId = req.query.workspaceId;
  if (!canalId || !sessoes[canalId]) return res.json({ status: "desconectado", qr: null, numero: null });
  // 🔒 MULTI-TENANT CRÍTICO: vazamento de QR permite que atacante CONECTE o WhatsApp
  // do cliente ao próprio celular. workspaceId obrigatório + validação rigorosa.
  if (!workspaceId) return res.status(400).json({ error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ error: v.motivo });

  const s = sessoes[canalId];
  res.json({ status: s.status, qr: s.qrCode || null, numero: s.numeroConectado || null });
});

app.post("/assumir", async (req, res) => {
  const { numero, canalId, workspaceId, atendenteEmail } = req.body;
  // 🔒 SEGURANÇA MULTI-TENANT: workspaceId e canalId são OBRIGATÓRIOS.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório (segurança multi-tenant)" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });
  // 🔒 Valida que canal pertence ao workspace
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  if (sessoes[canalId]) sessoes[canalId].assumidos.add(numero);
  const atendenteValor = atendenteEmail || "Humano";
  console.log(`👤 /assumir → ws=${workspaceId} canal=${canalId} numero=${numero} atendente=${atendenteValor}`);
  await supabase.from("atendimentos").update({
    atendente: atendenteValor,
    status: "aberto",
    bloqueado_ia: true,
    bloqueado_fluxo: true,
    bloqueado_typebot: true,
  })
    .eq("numero", numero)
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .in("status", ["pendente", "aberto"]);
  res.json({ success: true });
});

app.post("/devolver", async (req, res) => {
  const { numero, canalId, workspaceId } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório (segurança multi-tenant)" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  if (sessoes[canalId]) sessoes[canalId].assumidos.delete(numero);
  await supabase.from("atendimentos").update({
    atendente: "BOT",
    status: "aberto",
    bloqueado_ia: false,
    bloqueado_fluxo: false,
    bloqueado_typebot: false,
  })
    .eq("numero", numero)
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId);
  await finalizarSessaoFluxo(workspaceId, numero);
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════
// 🆕 ROTAS DE VARIÁVEIS DE FLUXO (acesso externo às variáveis salvas)
// ═══════════════════════════════════════════════════════════════════════
// Permite consultar variáveis capturadas pelos fluxos do CRM, dashboards, etc.
// Sempre exige workspaceId (segurança multi-tenant).

// GET /fluxo-variaveis?workspaceId=X&numero=Y[&canalId=Z]
// Retorna todas as variáveis salvas pra esse cliente
app.get("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, numero, canalId } = req.query;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    let query = supabase.from("fluxo_variaveis").select("nome, valor, updated_at")
      .eq("workspace_id", workspaceId)
      .eq("numero", numeroLimpo);

    if (canalId) query = query.or(`canal_id.eq.${canalId},canal_id.is.null`);

    const { data, error } = await query.order("nome");
    if (error) throw error;

    // Transforma array em objeto { nome: valor }
    const variaveis = {};
    (data || []).forEach(v => { variaveis[v.nome] = v.valor; });

    res.json({ success: true, variaveis, total: (data || []).length });
  } catch (e) {
    console.error("❌ /fluxo-variaveis GET:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /fluxo-variaveis
// Body: { workspaceId, canalId?, numero, nome, valor }
// Seta UMA variável manualmente (ex: marcar cliente como VIP)
app.post("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, canalId, numero, nome, valor } = req.body;
  if (!workspaceId || !numero || !nome) {
    return res.status(400).json({ success: false, error: "workspaceId, numero e nome são obrigatórios" });
  }

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    const { error } = await supabase.from("fluxo_variaveis").upsert({
      workspace_id: workspaceId,
      canal_id: canalId || null,
      numero: numeroLimpo,
      nome,
      valor: valor === null || valor === undefined ? "" : String(valor),
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id,canal_id,numero,nome" });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error("❌ /fluxo-variaveis POST:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// DELETE /fluxo-variaveis?workspaceId=X&numero=Y[&nome=Z]
// Apaga 1 variável (com nome) ou todas (sem nome)
app.delete("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, numero, nome, canalId } = req.query;
  if (!workspaceId || !numero) {
    return res.status(400).json({ success: false, error: "workspaceId e numero obrigatórios" });
  }

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    let query = supabase.from("fluxo_variaveis").delete()
      .eq("workspace_id", workspaceId)
      .eq("numero", numeroLimpo);
    if (nome) query = query.eq("nome", nome);
    if (canalId) query = query.eq("canal_id", canalId);

    const { error } = await query;
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error("❌ /fluxo-variaveis DELETE:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/finalizar", async (req, res) => {
  // 🆕 quemFinalizou: opcional — quando atendente finaliza pelo frontend, manda o email dele.
  //    É usado pra (a) marcar atendente_finalizou (pra reabrir no mesmo) e
  //    (b) decidir aplicar bloqueio (só finalização HUMANA aplica bloqueio).
  //    Se vier vazio, é finalização "sistema" (botão "Encerrar +2 dias", bot, etc) → não bloqueia.
  const { numero, canalId, workspaceId, quemFinalizou } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório (segurança multi-tenant)" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const numeroLimpo = String(numero).replace(/\D/g, "");
  if (sessoes[canalId]) {
    sessoes[canalId].assumidos.delete(numeroLimpo);
    sessoes[canalId].assumidos.delete(numero);
    delete sessoes[canalId].conversas[numeroLimpo];
    delete sessoes[canalId].conversas[numero];
    console.log(`🧹 /finalizar → memória IA limpa para ${numeroLimpo} no canal ${canalId}`);
  }

  // 🆕 BLOQUEIO PÓS-FINALIZAÇÃO — só aplica se for finalização MANUAL HUMANA
  // (quemFinalizou é um email real). Sistema/bot/inatividade NÃO bloqueia, pra evitar
  // bad UX (cliente nunca atendido virar bloqueado).
  const ehFinalizacaoHumana = !!quemFinalizou && quemFinalizou.includes("@");

  const updatePatch = { status: "resolvido" };

  if (ehFinalizacaoHumana) {
    try {
      // Pega config de horas do workspace (default 24h)
      const { data: ws } = await supabase.from("workspaces")
        .select("bloqueio_pos_finalizacao_horas").eq("username", workspaceId).single();
      const horas = ws?.bloqueio_pos_finalizacao_horas ?? 24;

      if (horas > 0) {
        // Calcula timestamp futuro
        const bloqueadoAte = new Date(Date.now() + horas * 60 * 60 * 1000).toISOString();
        updatePatch.bloqueado_ate = bloqueadoAte;
        updatePatch.atendente_finalizou = quemFinalizou;
        console.log(`🔒 [Bloqueio] ${numeroLimpo} bloqueado até ${bloqueadoAte} (${horas}h) por ${quemFinalizou}`);
      }
    } catch (e) {
      console.error("Erro ao buscar config de bloqueio (ignorando):", e.message);
      // continua sem bloqueio se a config falhar
    }
  }

  await supabase.from("atendimentos").update(updatePatch)
    .eq("numero", numeroLimpo)
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId);
  await finalizarSessaoFluxo(workspaceId, numeroLimpo);
  res.json({ success: true });
});

app.post("/enviar", async (req, res) => {
  const { numero, mensagem, canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT CRÍTICO: workspaceId obrigatório + validação rigorosa.
  // Antes, atacante podia enviar msg pelo WhatsApp de OUTRO cliente (envio via canal alheio).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    let sessao = sessoes[canalId];

    if (!sessao) {
      const config = await getConfigCanal(canalId);
      if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
      if (config.tipo === "waba") {
        criarSessaoWaba(config);
        sessao = sessoes[canalId];
      } else if (config.tipo === "webjs" && sessaoWebjsSalva(canalId)) {
        console.log(`🔄 Canal ${canalId} (WebJS): restaurando sessão salva sob demanda`);
        criarSessaoWebjs(config);
        sessao = sessoes[canalId];
        for (let i = 0; i < 30; i++) {
          if (sessao.status === "conectado") break;
          await new Promise(r => setTimeout(r, 500));
        }
      } else {
        return res.status(500).json({ success: false, error: "Canal WebJS não conectado (escanear QR primeiro)" });
      }
    }

    const numeroSanitizado = String(numero).replace(/\D/g, "");
    console.log(`📤 [Canal:${canalId}/${sessao.nome}] Enviando para ${numeroSanitizado}`);

    if (sessao.tipo === "waba") {
      try {
        await enviarMensagemWaba(sessao.configIA, numeroSanitizado, mensagem);
        console.log(`✅ [Canal:${canalId}] WABA enviado`);
      } catch (e) {
        console.error(`❌ [Canal:${canalId}] WABA erro:`, e.message);
        return res.status(500).json({ success: false, error: "WABA: " + e.message });
      }
    } else {
      if (!sessao.client || sessao.status !== "conectado") return res.status(500).json({ success: false, error: "Canal WebJS desconectado" });
      let resEnvio = await enviarTextoWebjs(sessao.client, numeroSanitizado, mensagem);

      // 🆕 v4.5 — Auto-recuperação de Chromium zumbi com retry automático (só pra texto,
      //           porque a mensagem fica em memória e dá pra retransmitir sem o usuário reenviar)
      if (!resEnvio.success && ehErroChromiumZumbi(resEnvio.error)) {
        console.log(`🆘 [Canal:${canalId}] Texto: Chromium zumbi detectado, auto-recuperando...`);
        const recup = await reconectarCanalSilencioso(canalId, "timeout no envio de texto");
        if (recup.ok) {
          const novaSessao = sessoes[canalId];
          if (novaSessao && novaSessao.client && novaSessao.status === "conectado") {
            resEnvio = await enviarTextoWebjs(novaSessao.client, numeroSanitizado, mensagem);
            if (resEnvio.success) {
              console.log(`✅ [Canal:${canalId}] Texto retransmitido após auto-recuperação`);
              sessao = novaSessao;
            }
          }
        }
      }

      if (!resEnvio.success) {
        return res.status(500).json({ success: false, error: resEnvio.error });
      }
    }
    await supabase.from("mensagens").insert([{ numero: numeroSanitizado, mensagem, de: "humano", workspace_id: sessao.workspaceId, canal_id: canalId }]);
    res.json({ success: true, canal: sessao.tipo });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/enviar-audio", upload.single("audio"), async (req, res) => {
  try {
    const { numero, canalId, workspaceId } = req.body;
    if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
    // 🔒 MULTI-TENANT: workspaceId obrigatório + validação.
    if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
    const v = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!v.ok) {
      try { if (req.file?.path) fs.unlinkSync(req.file.path); } catch (e) {}
      return res.status(403).json({ success: false, error: v.motivo });
    }

    const file = req.file;
    if (!file || !numero) return res.status(400).json({ success: false, error: "Arquivo e número obrigatórios" });

    let sessao = sessoes[canalId];
    if (!sessao) {
      const config = await getConfigCanal(canalId);
      if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
      // 🆕 Suporte WABA — antes era só WebJS. Agora carrega sessão correspondente ao tipo do canal.
      if (config.tipo === "waba") {
        criarSessaoWaba(config);
        sessao = sessoes[canalId];
      } else if (config.tipo === "webjs") {
        if (!sessaoWebjsSalva(canalId)) return res.status(500).json({ success: false, error: "Canal não conectado" });
        console.log(`🔄 Canal ${canalId} (WebJS): restaurando para envio de áudio`);
        criarSessaoWebjs(config);
        sessao = sessoes[canalId];
        for (let i = 0; i < 30; i++) {
          if (sessao.status === "conectado") break;
          await new Promise(r => setTimeout(r, 500));
        }
      } else {
        return res.status(500).json({ success: false, error: "Tipo de canal desconhecido" });
      }
    }

    const numeroSanitizado = String(numero).replace(/\D/g, "");
    let filepath = file.path; let filename = file.filename;

    // 🆕 Conversão pra OGG opus serve pros DOIS canais — WABA exige "audio/ogg; codecs=opus"
    // pra mensagem ser exibida como áudio nativo (mensagem de voz), e WebJS já usa esse formato.
    const oggPath = filepath.replace(/\.[^.]+$/, "") + "_converted.ogg";
    const oggFilename = filename.replace(/\.[^.]+$/, "") + "_converted.ogg";
    let audioConvertidoParaOgg = false;
    try {
      // 🆕 v4.4 — Fix áudio truncado em ~10s. WebM/Opus do MediaRecorder do navegador não tem
      //    duration no header (gravação em streaming). Sem -analyzeduration alto, ffmpeg só lê
      //    os primeiros 5s (default) e trunca o output silenciosamente — sai com código 0 mas
      //    com áudio incompleto. -fflags +genpts regenera timestamps caso PTS estejam faltando.
      //    stdio captura stderr pra log útil quando conversão falhar.
      execSync(`ffmpeg -y -fflags +genpts -analyzeduration 100M -probesize 100M -i "${filepath}" -vn -map_metadata -1 -ac 1 -ar 48000 -c:a libopus -b:a 32k -application voip -vbr on -compression_level 10 -avoid_negative_ts make_zero -f ogg "${oggPath}"`, { stdio: ["ignore", "ignore", "pipe"] });

      const probe = JSON.parse(execSync(
        `ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,channels,sample_rate -show_entries format=format_name,duration -of json "${oggPath}"`,
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      ));
      const streamAudio = probe?.streams?.[0];
      const formato = String(probe?.format?.format_name || "").toLowerCase();
      const duracao = Number(probe?.format?.duration || 0);
      const tamanhoOgg = fs.statSync(oggPath).size;
      if (streamAudio?.codec_name !== "opus" || !formato.includes("ogg") || !Number.isFinite(duracao) || duracao <= 0 || tamanhoOgg <= 0) {
        throw new Error(`OGG/Opus inválido (codec=${streamAudio?.codec_name || "?"}, formato=${formato || "?"}, duração=${duracao || 0}, bytes=${tamanhoOgg})`);
      }
      try { fs.unlinkSync(filepath); } catch (e) {}
      filepath = oggPath; filename = oggFilename;
      audioConvertidoParaOgg = true;
      console.log(`🎤 [Canal:${canalId}] Áudio validado: OGG/Opus, ${streamAudio.channels} canal(is), ${streamAudio.sample_rate}Hz, ${duracao.toFixed(2)}s, ${tamanhoOgg} bytes`);
    } catch (convErr) {
      const stderr = convErr.stderr ? convErr.stderr.toString() : "";
      console.error(`❌ [Canal:${canalId}] Conversão de áudio falhou:`, convErr.message, stderr.slice(-500));
      try { if (fs.existsSync(oggPath)) fs.unlinkSync(oggPath); } catch (e) {}
    }

    // 🆕 BIFURCAÇÃO: WABA segue caminho próprio (upload + send via Graph API)
    //                WebJS continua exatamente como antes (MessageMedia + sendAudioAsVoice)
    if (sessao.tipo === "waba") {
      try {
        if (!audioConvertidoParaOgg) {
          throw new Error("Não foi possível preparar o áudio no formato OGG/Opus aceito pelo WhatsApp. Verifique o FFmpeg do servidor e grave novamente.");
        }
        // 1) Upload do áudio pro endpoint /media da Meta — igual ao /enviar-midia
        const fileBuffer = fs.readFileSync(filepath);
        const blob = new Blob([fileBuffer], { type: "audio/ogg" });

        const fd = new FormData();
        fd.append("messaging_product", "whatsapp");
        fd.append("type", "audio/ogg");
        fd.append("file", blob, filename);

        const uploadResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/media`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${sessao.configIA.token}` },
          body: fd
        });
        const uploadData = await uploadResp.json();
        if (!uploadResp.ok || uploadData.error || !uploadData.id) {
          console.error(`❌ [Canal:${canalId}] WABA áudio upload falhou:`, JSON.stringify(uploadData));
          throw new Error(formatarErroMetaWaba("upload_audio", uploadData, uploadResp.status));
        }
        const mediaId = uploadData.id;
        console.log(`📤 [Canal:${canalId}] WABA upload áudio OK, media_id=${mediaId}`);

        // 2) Envia mensagem com type=audio + media_id — Meta exibe como mensagem de voz nativa
        const sendResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/messages`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${sessao.configIA.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: numeroSanitizado,
            type: "audio",
            audio: { id: mediaId, voice: true }
          })
        });
        const sendData = await sendResp.json();
        if (!sendResp.ok || sendData.error) {
          // Erros típicos:
          //  (#131047) Re-engagement message — passou da janela de 24h, precisa template antes
          //  (#131026) Message undeliverable — número não tem WhatsApp
          console.error(`❌ [Canal:${canalId}] WABA áudio envio falhou:`, JSON.stringify(sendData));
          throw new Error(formatarErroMetaWaba("send_audio", sendData, sendResp.status));
        }
        console.log(`✅ [Canal:${canalId}] WABA áudio enviado pra ${numeroSanitizado}`);
      } catch (e) {
        console.error(`❌ [Canal:${canalId}] WABA áudio erro detalhado:`, e.message);
        try { fs.unlinkSync(filepath); } catch (eDel) {}
        return res.status(500).json({ success: false, error: "WABA: " + e.message });
      }

      // Move o arquivo pra /audios pra preview no chat (mesma lógica do WebJS)
      const finalName = filename;
      // arquivo já tá em AUDIOS_DIR porque o multer salva lá; só salvamos no banco e respondemos
      await supabase.from("mensagens").insert([{
        numero: numeroSanitizado,
        mensagem: `[audio:${finalName}]`,
        de: "humano",
        workspace_id: sessao.workspaceId,
        canal_id: parseInt(canalId)
      }]);
      console.log(`🎤 [Canal:${canalId}] Áudio WABA enviado: ${finalName}`);
      return res.json({ success: true, filename: finalName, canal: "waba" });
    }

    // ─── WebJS (caminho original, intacto) ───
    if (!sessao?.client || sessao.tipo !== "webjs") return res.status(500).json({ success: false, error: "Sessão WebJS não disponível" });
    const media = MessageMedia.fromFilePath(filepath);
    let enviado = false;
    try { await sessao.client.sendMessage(`${numeroSanitizado}@c.us`, media, { sendAudioAsVoice: true }); enviado = true; }
    catch (e1) {
      try { await sessao.client.sendMessage(`${numeroSanitizado}@lid`, media, { sendAudioAsVoice: true }); enviado = true; }
      catch (e2) {
        // 🆕 v4.5 — Chromium zumbi: dispara auto-reconectar em background + msg clara
        if (ehErroChromiumZumbi(e2)) {
          reconectarCanalSilencioso(canalId, "timeout no envio de áudio").catch(() => {});
          try { fs.unlinkSync(filepath); } catch (eDel) {}
          return res.status(503).json({
            success: false,
            error: "⏳ Canal travou momentaneamente e está sendo reconectado automaticamente. Grave novamente em ~20 segundos.",
            autoReconectando: true
          });
        }
        return res.status(500).json({ success: false, error: e2.message });
      }
    }
    if (enviado) {
      await supabase.from("mensagens").insert([{ numero: numeroSanitizado, mensagem: `[audio:${filename}]`, de: "humano", workspace_id: sessao.workspaceId, canal_id: canalId }]);
      console.log(`🎤 [Canal:${canalId}] Áudio enviado: ${filename}`);
      res.json({ success: true, filename, canal: "webjs" });
    }
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

// 🆕 ENVIAR MÍDIA — aceita qualquer arquivo (imagem/vídeo/PDF/Excel/doc) via FormData.
app.post("/enviar-midia", upload.single("arquivo"), async (req, res) => {
  try {
    const { numero, canalId, legenda, workspaceId } = req.body;
    const file = req.file;
    if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
    // 🔒 MULTI-TENANT: workspaceId obrigatório + validação.
    if (!workspaceId) {
      try { if (file?.path) fs.unlinkSync(file.path); } catch (e) {}
      return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
    }
    const v = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!v.ok) {
      try { if (file?.path) fs.unlinkSync(file.path); } catch (e) {}
      return res.status(403).json({ success: false, error: v.motivo });
    }
    if (!file || !numero) return res.status(400).json({ success: false, error: "Arquivo e número obrigatórios" });

    let sessao = sessoes[canalId];
    if (!sessao) {
      const config = await getConfigCanal(canalId);
      if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
      if (config.tipo === "waba") {
        criarSessaoWaba(config);
        sessao = sessoes[canalId];
      } else if (config.tipo === "webjs" && sessaoWebjsSalva(canalId)) {
        criarSessaoWebjs(config);
        sessao = sessoes[canalId];
        for (let i = 0; i < 30; i++) {
          if (sessao.status === "conectado") break;
          await new Promise(r => setTimeout(r, 500));
        }
      } else {
        return res.status(500).json({ success: false, error: "Canal não conectado" });
      }
    }

    const numeroSanitizado = String(numero).replace(/\D/g, "");
    const filepath = file.path;
    const filename = file.originalname || file.filename;
    const mimetype = file.mimetype || "application/octet-stream";
    console.log(`📎 [Canal:${canalId}/${sessao.nome}] Enviando mídia "${filename}" (${mimetype}) para ${numeroSanitizado}`);

    const ehImagem = mimetype.startsWith("image/");
    const ehVideo = mimetype.startsWith("video/");
    const ehAudio = mimetype.startsWith("audio/");
    const tipoMidia = ehImagem ? "image" : ehVideo ? "video" : ehAudio ? "audio" : "document";

    // 🆕 VALIDAÇÃO POR TIPO — limites reais do WhatsApp (defesa em profundidade caso frontend seja burlado)
    // Imagem: 5MB · Vídeo: 16MB · Áudio: 16MB · Documento: 100MB
    const tamanhoMB = file.size / 1024 / 1024;
    const limiteMB = ehImagem ? 5 : (ehVideo || ehAudio) ? 16 : 100;
    if (tamanhoMB > limiteMB) {
      try { fs.unlinkSync(filepath); } catch (e) {}
      const tipoLabel = ehImagem ? "imagem" : ehVideo ? "vídeo" : ehAudio ? "áudio" : "documento";
      console.warn(`⚠️ [/enviar-midia] Arquivo rejeitado: ${tipoLabel} de ${tamanhoMB.toFixed(1)}MB > limite ${limiteMB}MB`);
      return res.status(400).json({
        success: false,
        error: `${tipoLabel.charAt(0).toUpperCase() + tipoLabel.slice(1)} muito grande (${tamanhoMB.toFixed(1)}MB). WhatsApp aceita até ${limiteMB}MB pra ${tipoLabel}.`
      });
    }

    if (sessao.tipo === "waba") {
      try {
        const fileBuffer = fs.readFileSync(filepath);
        const blob = new Blob([fileBuffer], { type: mimetype });

        const fd = new FormData();
        fd.append("messaging_product", "whatsapp");
        fd.append("type", mimetype);
        fd.append("file", blob, filename);

        const uploadResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/media`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${sessao.configIA.token}` },
          body: fd
        });
        const uploadData = await uploadResp.json();
        if (uploadData.error || !uploadData.id) {
          throw new Error(uploadData.error?.message || "Upload WABA falhou: " + JSON.stringify(uploadData));
        }
        const mediaId = uploadData.id;
        console.log(`📤 [Canal:${canalId}] WABA upload OK, media_id=${mediaId}`);

        const body = {
          messaging_product: "whatsapp",
          to: numeroSanitizado,
          type: tipoMidia,
          [tipoMidia]: { id: mediaId }
        };
        if (legenda && (ehImagem || ehVideo || tipoMidia === "document")) {
          body[tipoMidia].caption = legenda;
        }
        if (tipoMidia === "document") body[tipoMidia].filename = filename;

        const sendResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/messages`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${sessao.configIA.token}`, "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const sendData = await sendResp.json();
        if (sendData.error) throw new Error(sendData.error.message);
        console.log(`✅ [Canal:${canalId}] WABA mídia enviada (${tipoMidia})`);
      } catch (e) {
        console.error(`❌ [Canal:${canalId}] WABA mídia erro:`, e.message);
        try { fs.unlinkSync(filepath); } catch (eDel) {}
        return res.status(500).json({ success: false, error: "WABA: " + e.message });
      }
    } else {
      if (!sessao.client || sessao.status !== "conectado") {
        try { fs.unlinkSync(filepath); } catch (e) {}
        return res.status(500).json({ success: false, error: "Canal WebJS desconectado" });
      }
      try {
        const media = MessageMedia.fromFilePath(filepath);
        media.filename = filename;
        const opts = legenda ? { caption: legenda } : {};
        try {
          await sessao.client.sendMessage(`${numeroSanitizado}@c.us`, media, opts);
        } catch (e1) {
          const numeroId = await sessao.client.getNumberId(numeroSanitizado).catch(() => null);
          if (!numeroId) throw e1;
          await sessao.client.sendMessage(numeroId._serialized, media, opts);
        }
        console.log(`✅ [Canal:${canalId}] WebJS mídia enviada (${tipoMidia})`);
      } catch (e) {
        console.error(`❌ [Canal:${canalId}] WebJS mídia erro:`, e.message);
        try { fs.unlinkSync(filepath); } catch (eDel) {}

        // 🆕 v4.5 — Chromium zumbi: dispara auto-reconectar EM BACKGROUND (sem await)
        //           e devolve 503 com mensagem clara. Usuário reenvia em ~20s e funciona.
        //           Não dá pra retransmitir mídia automaticamente porque o arquivo foi descartado.
        if (ehErroChromiumZumbi(e)) {
          reconectarCanalSilencioso(canalId, "timeout no envio de mídia").catch(() => {});
          return res.status(503).json({
            success: false,
            error: "⏳ Canal travou momentaneamente e está sendo reconectado automaticamente. Reenvie a mídia em ~20 segundos.",
            autoReconectando: true
          });
        }

        return res.status(500).json({ success: false, error: e.message });
      }
    }

    const finalName = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${filename.replace(/[^\w.-]/g, "_")}`;
    const finalPath = path.join(AUDIOS_DIR, finalName);
    try { fs.renameSync(filepath, finalPath); } catch (e) {
      try { fs.copyFileSync(filepath, finalPath); fs.unlinkSync(filepath); } catch (e2) {}
    }

    const prefixo = ehImagem ? "[img:" : ehVideo ? "[video:" : ehAudio ? "[audio:" : "[file:";
    const mensagemSalva = `${prefixo}${finalName}]${legenda ? `\n${legenda}` : ""}`;

    await supabase.from("mensagens").insert([{
      numero: numeroSanitizado,
      mensagem: mensagemSalva,
      de: "humano",
      workspace_id: sessao.workspaceId,
      canal_id: parseInt(canalId)
    }]);

    res.json({ success: true, tipo: tipoMidia, filename: finalName });
  } catch (error) {
    console.error("❌ /enviar-midia:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 🆕 ENVIAR MÍDIA POR URL — usado pelas Respostas Rápidas com mídia pré-anexada.
// O arquivo já está no Supabase Storage (bucket respostas-rapidas-midia, pasta /{workspaceId}/).
// O backend baixa a URL, salva em disco temporariamente e usa o mesmo fluxo do /enviar-midia.
// 🔒 MULTI-TENANT: workspaceId obrigatório + validação de canal igual ao /enviar-midia.
app.post("/enviar-midia-url", async (req, res) => {
  const tmpPath = path.join(AUDIOS_DIR, `tmp_resprapida_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);
  try {
    const { midiaUrl, midiaNome, numero, canalId, workspaceId, legenda } = req.body;
    if (!midiaUrl || !numero || !canalId || !workspaceId) {
      return res.status(400).json({ success: false, error: "midiaUrl, numero, canalId e workspaceId são obrigatórios" });
    }

    // 🔒 MULTI-TENANT: valida que o canal pertence ao workspace informado
    const v = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

    // 🔒 MULTI-TENANT: valida que a URL pertence ao workspace (path começa com /{workspaceId}/)
    // Impede que um workspace tente mandar mídia de outro workspace só mudando a URL.
    const urlCheck = decodeURIComponent(midiaUrl);
    if (!urlCheck.includes(`/respostas-rapidas-midia/${workspaceId}/`)) {
      console.warn(`⚠️ [/enviar-midia-url] URL suspeita (workspaceId=${workspaceId}): ${midiaUrl}`);
      return res.status(403).json({ success: false, error: "Acesso negado: mídia não pertence a este workspace" });
    }

    // Baixa o arquivo da URL do Storage pro disco temporário
    console.log(`📥 [/enviar-midia-url] Baixando mídia: ${midiaNome || midiaUrl}`);
    const fetchResp = await fetch(midiaUrl);
    if (!fetchResp.ok) return res.status(502).json({ success: false, error: `Não foi possível baixar a mídia: HTTP ${fetchResp.status}` });

    const contentType = fetchResp.headers.get("content-type") || "application/octet-stream";
    const buffer = Buffer.from(await fetchResp.arrayBuffer());
    fs.writeFileSync(tmpPath, buffer);

    const filename = midiaNome || path.basename(new URL(midiaUrl).pathname);
    const mimetype = contentType;
    const tamanhoMB = buffer.length / 1024 / 1024;

    const ehImagem = mimetype.startsWith("image/");
    const ehVideo = mimetype.startsWith("video/");
    const ehAudio = mimetype.startsWith("audio/");
    const tipoMidia = ehImagem ? "image" : ehVideo ? "video" : ehAudio ? "audio" : "document";

    // Mesmos limites do /enviar-midia
    const limiteMB = ehImagem ? 5 : (ehVideo || ehAudio) ? 16 : 100;
    if (tamanhoMB > limiteMB) {
      try { fs.unlinkSync(tmpPath); } catch (e) {}
      return res.status(400).json({ success: false, error: `Arquivo muito grande (${tamanhoMB.toFixed(1)}MB). Limite: ${limiteMB}MB.` });
    }

    let sessao = sessoes[canalId];
    if (!sessao) {
      const config = await getConfigCanal(canalId);
      if (!config) { try { fs.unlinkSync(tmpPath); } catch (e) {} return res.status(404).json({ success: false, error: "Canal não encontrado" }); }
      if (config.tipo === "waba") { criarSessaoWaba(config); sessao = sessoes[canalId]; }
      else if (config.tipo === "webjs" && sessaoWebjsSalva(canalId)) {
        criarSessaoWebjs(config); sessao = sessoes[canalId];
        for (let i = 0; i < 30; i++) { if (sessao.status === "conectado") break; await new Promise(r => setTimeout(r, 500)); }
      } else { try { fs.unlinkSync(tmpPath); } catch (e) {} return res.status(500).json({ success: false, error: "Canal não conectado" }); }
    }

    const numeroSanitizado = String(numero).replace(/\D/g, "");
    console.log(`📎 [Canal:${canalId}] Resposta rápida c/ mídia "${filename}" (${mimetype}) → ${numeroSanitizado}`);

    if (sessao.tipo === "waba") {
      const fileBuffer = fs.readFileSync(tmpPath);
      const blob = new Blob([fileBuffer], { type: mimetype });
      const fd = new FormData();
      fd.append("messaging_product", "whatsapp");
      fd.append("type", mimetype);
      fd.append("file", blob, filename);
      const uploadResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/media`, {
        method: "POST", headers: { "Authorization": `Bearer ${sessao.configIA.token}` }, body: fd
      });
      const uploadData = await uploadResp.json();
      if (uploadData.error || !uploadData.id) throw new Error(uploadData.error?.message || "Upload WABA falhou");
      const body = { messaging_product: "whatsapp", to: numeroSanitizado, type: tipoMidia, [tipoMidia]: { id: uploadData.id } };
      if (legenda && (ehImagem || ehVideo || tipoMidia === "document")) body[tipoMidia].caption = legenda;
      if (tipoMidia === "document") body[tipoMidia].filename = filename;
      const sendResp = await fetch(`https://graph.facebook.com/v19.0/${sessao.configIA.phone_number_id}/messages`, {
        method: "POST", headers: { "Authorization": `Bearer ${sessao.configIA.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      const sendData = await sendResp.json();
      if (sendData.error) throw new Error(sendData.error.message);
      console.log(`✅ [Canal:${canalId}] Resposta rápida WABA mídia enviada (${tipoMidia})`);
    } else {
      if (!sessao.client || sessao.status !== "conectado") {
        try { fs.unlinkSync(tmpPath); } catch (e) {}
        return res.status(500).json({ success: false, error: "Canal WebJS desconectado" });
      }
      const media = MessageMedia.fromFilePath(tmpPath);
      media.filename = filename;
      const opts = legenda ? { caption: legenda } : {};
      try {
        await sessao.client.sendMessage(`${numeroSanitizado}@c.us`, media, opts);
      } catch (e1) {
        const numeroId = await sessao.client.getNumberId(numeroSanitizado).catch(() => null);
        if (!numeroId) throw e1;
        await sessao.client.sendMessage(numeroId._serialized, media, opts);
      }
      console.log(`✅ [Canal:${canalId}] Resposta rápida WebJS mídia enviada (${tipoMidia})`);
    }

    // Salva no histórico de mensagens
    const finalName = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${filename.replace(/[^\w.-]/g, "_")}`;
    const finalPath = path.join(AUDIOS_DIR, finalName);
    try { fs.renameSync(tmpPath, finalPath); } catch (e) {
      try { fs.copyFileSync(tmpPath, finalPath); fs.unlinkSync(tmpPath); } catch (e2) { try { fs.unlinkSync(tmpPath); } catch (e3) {} }
    }
    const prefixo = ehImagem ? "[img:" : ehVideo ? "[video:" : ehAudio ? "[audio:" : "[file:";
    const mensagemSalva = `${prefixo}${finalName}]${legenda ? `\n${legenda}` : ""}`;
    await supabase.from("mensagens").insert([{
      numero: numeroSanitizado,
      mensagem: mensagemSalva,
      de: "humano",
      workspace_id: sessao.workspaceId,
      canal_id: parseInt(canalId)
    }]);

    res.json({ success: true, tipo: tipoMidia, filename: finalName });
  } catch (error) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
    console.error("❌ /enviar-midia-url:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 🆕 ENVIAR TEMPLATE — dispara template aprovado pra um único contato.
app.post("/enviar-template", async (req, res) => {
  try {
    const { numero, canalId, templateId, variaveis, workspaceId } = req.body;
    if (!canalId || !templateId || !numero) {
      return res.status(400).json({ success: false, error: "canalId, templateId e numero obrigatórios" });
    }
    // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal E template.
    // Antes, atacante podia usar canal/template alheios pra enviar mensagem em nome do cliente.
    if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
    const vc = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!vc.ok) return res.status(403).json({ success: false, error: vc.motivo });
    const vt = await validarTemplateDoWorkspace(templateId, workspaceId);
    if (!vt.ok) return res.status(403).json({ success: false, error: vt.motivo });

    // 🆕 FIX: o helper validarTemplateDoWorkspace retorna o template com campos limitados
    // (id, workspace_id, canal_id, meta_template_name, idioma, etc) — NÃO traz `status`.
    // Antes, isso fazia template.status ser undefined e o código rejeitar como "não aprovado"
    // mesmo quando o template estava aprovado de verdade. Recarrega o registro completo.
    const { data: template } = await supabase.from("templates_waba").select("*").eq("id", templateId).single();
    if (!template) return res.status(404).json({ success: false, error: "Template não encontrado" });
    if (template.status !== "aprovado") return res.status(400).json({ success: false, error: `Template não aprovado (status: ${template.status})` });

    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
    if (!canal || !canal.phone_number_id || !canal.token_waba) {
      return res.status(400).json({ success: false, error: "Canal WABA sem credenciais" });
    }

    // 🆕 Reaproveita o template já carregado acima (antes era uma 2ª query desnecessária)
    const tplFull = template;

    const numeroSanitizado = String(numero).replace(/\D/g, "");
    const varsInput = variaveis || {};

    const components = [];
    for (const comp of tplFull?.componentes || []) {
      if (comp.type === "BODY" && comp.text) {
        const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
        if (vars.length > 0) {
          components.push({
            type: "body",
            parameters: vars.map(varNum => ({
              type: "text",
              text: String(varsInput[varNum] ?? `{{${varNum}}}`)
            }))
          });
        }
      }
      if (comp.type === "HEADER" && comp.format === "TEXT" && comp.text) {
        const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
        if (vars.length > 0) {
          components.push({
            type: "header",
            parameters: vars.map(varNum => ({
              type: "text",
              text: String(varsInput[varNum] ?? `{{${varNum}}}`)
            }))
          });
        }
      }
    }

    const configEnvio = { phone_number_id: canal.phone_number_id, token: canal.token_waba };
    const respostaMeta = await enviarTemplateWaba(configEnvio, numeroSanitizado, template.meta_template_name, template.idioma, components);
    const providerMessageId = respostaMeta?.messages?.[0]?.id || null;

    let previewMsg = `[Template: ${tplFull?.nome_amigavel || template.meta_template_name}]`;
    try {
      const bodyComp = (tplFull?.componentes || []).find(c => c.type === "BODY");
      if (bodyComp?.text) {
        previewMsg = bodyComp.text.replace(/\{\{(\d+)\}\}/g, (match, num) => varsInput[num] ?? match);
      }
    } catch (e) {}

    await supabase.from("mensagens").insert([{
      numero: numeroSanitizado,
      mensagem: previewMsg,
      de: "humano",
      workspace_id: workspaceId,
      canal_id: parseInt(canalId),
      provider_message_id: providerMessageId,
      status_entrega: "enviado"
    }]);

    console.log(`📋 [Canal:${canalId}] Template "${template.meta_template_name}" enviado pra ${numeroSanitizado} (wamid: ${providerMessageId?.substring(0, 20)}...)`);
    res.json({ success: true, template: template.meta_template_name, provider_message_id: providerMessageId });
  } catch (error) {
    console.error("❌ /enviar-template:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/historico/:numero", async (req, res) => {
  const { numero } = req.params;
  const { workspaceId, canalId } = req.query;
  if (!workspaceId) return res.status(400).json({ error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ error: "canalId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ error: v.motivo });

  const { data } = await supabase.from("mensagens").select("*")
    .eq("numero", numero)
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .order("created_at", { ascending: true });
  res.json(data || []);
});

app.get("/status", async (req, res) => {
  const { canalId, workspaceId } = req.query;
  // 🔒 MULTI-TENANT: workspaceId obrigatório.
  // Antes, esse endpoint listava sessões de TODOS os workspaces sem filtro nenhum.
  if (!workspaceId) return res.status(400).json({ error: "workspaceId obrigatório (segurança multi-tenant)" });

  if (canalId && sessoes[canalId]) {
    const v = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!v.ok) return res.status(403).json({ error: v.motivo });
    const s = sessoes[canalId];
    return res.json({ canalId, status: s.status, tipo: s.tipo, numero: s.numeroConectado, nome: s.nome, modo: s.configIA?.modo });
  }
  // Sem canalId específico: lista só sessões do workspace
  const sessoesDoWs = Object.entries(sessoes)
    .filter(([cId, s]) => String(s.workspaceId) === String(workspaceId))
    .map(([cId, s]) => ({ canalId: parseInt(cId), workspaceId: s.workspaceId, tipo: s.tipo, nome: s.nome, status: s.status, numero: s.numeroConectado, modo: s.configIA?.modo }));
  res.json({ sessoes: sessoesDoWs, total: sessoesDoWs.length });
});

// ─── WEBHOOK META (WABA) ─────────────────────────────────────────────────────
// 🔒 MULTI-TENANT: webhooks da Meta NÃO precisam validação manual de workspace
// porque eles são autenticados via verify_token + waba_id. Só processa eventos
// do canal correspondente.


  Object.assign(ctx, {
    formatarErroMetaWaba,
    ehErroChromiumZumbi,
    reconectarCanalSilencioso,
    esperarRecuperacao,
    comTimeoutRecuperacao,
    periodoRecuperacao,
    jobRecuperacaoPublico,
    esperarCanalSemMovimento,
    idRecuperadoWebjs,
    dataRecuperadaWebjs,
    tipoMidiaRecuperada,
    conteudoRecuperadoLeve,
    contatoRecuperadoWebjs,
    mensagensJaSalvasNoPeriodo,
    mensagemRecuperadaJaExiste,
    adicionarMensagemAoIndice,
    atualizarAtendimentoRecuperado,
    salvarRecuperada,
    processarJobRecuperacao,
    executarFilaRecuperacao
  });
  return ctx;
};
