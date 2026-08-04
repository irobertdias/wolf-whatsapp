module.exports = function carregar_recuperacao(ctx) {
  let {
    sessoes,
    LocalAuth,
    supabase,
    jobsRecuperacao,
    jobAtivoPorCanal,
    filaRecuperacao,
    ultimaMensagemAoVivoPorCanal,
    processandoFilaRecuperacao,
    operacoesWebjsEmAndamento,
    formatarNumero,
    normalizarNumero,
    sessaoWebjsSalva,
    limparLocksSessaoWebjs,
    distribuirViaRoleta,
    getConfigCanal,
    criarSessaoWebjs
  } = ctx;

function ehErroChromiumZumbi(erro) {
  const msg = ((erro && erro.message) || String(erro || "")).toLowerCase();
  return msg.includes("runtime.callfunctionon") ||
         msg.includes("protocoltimeout") ||
         msg.includes("navigating frame was detached") ||
         msg.includes("detached frame") ||
         msg.includes("target closed") ||
         msg.includes("execution context was destroyed") ||
         msg.includes("session closed") ||
         msg.includes("protocol error");
}

// Reconecta um canal WebJS internamente (sem precisar de request HTTP).
// Preserva LocalAuth — não pede QR de novo se a sessão tá no disco.
// Retorna { ok, mensagem }. Aguarda até 20s pelo "conectado".
async function reconectarCanalSilencioso(canalId, motivo = "auto-recuperação") {
  const chaveCanal = String(canalId);
  if (operacoesWebjsEmAndamento.has(chaveCanal)) {
    return { ok: false, mensagem: "canal ja possui uma operacao de conexao em andamento" };
  }
  operacoesWebjsEmAndamento.add(chaveCanal);
  console.log(`🆘 [auto-reconectar] Canal ${canalId}: ${motivo}`);
  try {
    const sessao = sessoes[canalId];
    if (sessao && sessao.client) {
      try { await sessao.client.destroy(); } catch (e) { /* chromium morto, segue */ }
    }
    delete sessoes[canalId];
    try { await ctx.atualizarStatusCanal(canalId, "desconectado", ""); } catch (e) {}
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
  } finally {
    operacoesWebjsEmAndamento.delete(chaveCanal);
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

function descreverErroRecuperacao(erro) {
  if (erro?.stack && String(erro.stack).trim()) return String(erro.stack).trim();
  if (erro?.message && String(erro.message).trim()) return String(erro.message).trim();
  if (typeof erro === "string" && erro.trim()) return erro.trim();
  try { return JSON.stringify(erro); } catch (_) { return String(erro || "erro desconhecido"); }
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
    ignoradasSemContato: job.ignoradasSemContato || 0,
    ignoradasSemConteudo: job.ignoradasSemConteudo || 0,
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

async function resolverTelefoneLidRecuperacao(client, jid) {
  if (!String(jid || "").includes("@lid")) return null;
  try {
    if (typeof client.getContactLidAndPhone === "function") {
      const mapeamentos = await client.getContactLidAndPhone([jid]);
      const pn = mapeamentos?.[0]?.pn || null;
      const numero = String(pn || "").replace(/\D/g, "");
      if (numero.length >= 8 && numero.length <= 15) return numero;
    }
  } catch (_) {}
  try {
    const pn = await client.pupPage.evaluate((lid) => {
      const wid = window.require("WAWebWidFactory")?.createWid?.(lid);
      const telefone = window.require("WAWebApiContact")?.getPhoneNumber?.(wid);
      return telefone?._serialized || telefone?.user || String(telefone || "");
    }, jid);
    const numero = String(pn || "").replace(/\D/g, "");
    if (numero.length >= 8 && numero.length <= 15) return numero;
  } catch (_) {}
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
  if (!numero && contato?.id?._serialized?.endsWith("@lid") && contato?.id?.user) {
    numero = await resolverTelefoneLidRecuperacao(client, contato.id._serialized);
  }
  if (!numero && jid.includes("@lid")) numero = await resolverTelefoneLidRecuperacao(client, jid);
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

async function buscarMensagensRecuperacaoDireto(client, chatId, limite) {
  return comTimeoutRecuperacao(
    client.pupPage.evaluate(async (id, maximo) => {
      const colecoes = window.require("WAWebCollections");
      let chat = null;
      let erroCarga = null;
      try {
        chat = await window.WWebJS.getChat(id, { getAsModel: false });
      } catch (erro) {
        erroCarga = erro;
      }
      if (!chat) {
        try {
          const wid = window.require("WAWebWidFactory")?.createWid?.(id);
          chat = colecoes?.Chat?.get?.(wid) || await colecoes?.Chat?.find?.(wid);
        } catch (erro) {
          erroCarga = erroCarga || erro;
        }
      }

      const filtro = mensagem => !mensagem?.isNotification;
      let mensagens = (chat?.msgs?.getModelsArray?.() || []).filter(filtro);

      // Chats fora da tela ficam apenas como cabeçalho no Store.Chat. Abre o
      // chat pelo mecanismo do próprio whatsapp-web.js para carregar chat.msgs.
      if (mensagens.length === 0 && chat) {
        try {
          const cmd = window.require("WAWebCmd")?.Cmd;
          if (cmd?.openChatBottom) {
            await cmd.openChatBottom({ chat });
            await new Promise(resolve => setTimeout(resolve, 900));
            chat = await window.WWebJS.getChat(id, { getAsModel: false }) || chat;
            mensagens = (chat?.msgs?.getModelsArray?.() || []).filter(filtro);
          }
        } catch (erro) {
          erroCarga = erroCarga || erro;
        }
      }

      // Algumas versões ainda deixam apenas a última mensagem no modelo.
      if (mensagens.length === 0 && chat) {
        const ultima = chat.lastMessage || chat.lastMsg || chat?._data?.lastMessage || null;
        if (ultima && filtro(ultima)) mensagens = [ultima];
      }
      while (chat && mensagens.length < maximo) {
        let anteriores = [];
        try {
          anteriores = await window.require("WAWebChatLoadMessages")?.loadEarlierMsgs?.({ chat });
        } catch (erro) {
          erroCarga = erroCarga || erro;
          break;
        }
        if (!Array.isArray(anteriores) || anteriores.length === 0) break;
        mensagens = [...anteriores.filter(filtro), ...mensagens];
      }

      // Algumas versões deixam chat.msgs vazio mesmo com a conversa listada.
      // Nesse caso, usa a coleção global e filtra somente o JID desta conversa.
      if (mensagens.length === 0) {
        const serializar = valor => valor?._serialized || String(valor || "");
        mensagens = (colecoes?.Msg?.getModelsArray?.() || []).filter(mensagem => {
          if (!filtro(mensagem)) return false;
          const remoto = serializar(mensagem?.id?.remote || mensagem?.chatId || mensagem?.from || mensagem?.to);
          return remoto === id;
        });
      }

      if (mensagens.length === 0) {
        const detalhe = erroCarga?.message || (chat ? "chat carregado sem mensagens" : "chat não localizado");
        throw new Error("WhatsApp não liberou as mensagens da conversa: " + detalhe);
      }
      mensagens.sort((x, y) => Number(x?.t || 0) - Number(y?.t || 0));
      if (mensagens.length > maximo) mensagens = mensagens.slice(-maximo);

      return mensagens.map(mensagem => {
        try { return window.WWebJS.getMessageModel(mensagem); } catch (_) {}
        const remoto = mensagem?.id?.remote?._serialized || mensagem?.id?.remote || id;
        const serializado = mensagem?.id?._serialized || "";
        const fromMe = !!mensagem?.id?.fromMe;
        const tipo = String(mensagem?.type || "chat");
        return {
          id: { _serialized: serializado, fromMe },
          _data: { id: { _serialized: serializado, fromMe }, t: mensagem?.t, notifyName: mensagem?.notifyName || "" },
          body: mensagem?.body || mensagem?.caption || "",
          type: tipo,
          timestamp: Number(mensagem?.t || 0),
          fromMe,
          from: fromMe ? (mensagem?.from?._serialized || mensagem?.from || "") : remoto,
          to: fromMe ? remoto : (mensagem?.to?._serialized || mensagem?.to || ""),
          hasMedia: ["ptt", "audio", "image", "video", "document", "sticker"].includes(tipo),
          location: mensagem?.location || null,
        };
      }).filter(Boolean);
    }, chatId, limite),
    35000,
    "Leitura direta da conversa"
  );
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
  const inicioEmSegundos = Math.floor(job.inicioMs / 1000);
  let recentes = [];
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    recentes = await comTimeoutRecuperacao(
      sessao.client.pupPage.evaluate((inicio) => {
        let colecao = window.Store?.Chat || null;
        if (!colecao?.getModelsArray) {
          try { colecao = window.require("WAWebCollections")?.Chat || null; } catch (_) {}
        }
        const chats = colecao?.getModelsArray?.() || [];
        return chats
          .map(chat => {
            const mensagens = chat?.msgs?.getModelsArray?.() || [];
            const ultima = mensagens.length ? mensagens[mensagens.length - 1] : null;
            return {
              id: chat?.id?._serialized || chat?._data?.id?._serialized || "",
              timestamp: Number(chat?.t || chat?.timestamp || chat?.lastMessage?.t || ultima?.t || 0),
              grupo: !!(chat?.isGroup || chat?.groupMetadata || chat?._data?.groupMetadata),
            };
          })
          .filter(chat => chat.id && !chat.grupo && chat.timestamp >= inicio && !/@g\.us|@broadcast|status@broadcast|@newsletter/i.test(chat.id))
          .sort((x, y) => y.timestamp - x.timestamp);
      }, inicioEmSegundos),
      20000,
      "Leitura resumida das conversas"
    );
    if (recentes.length > 0) break;
    if (tentativa < 3) {
      job.etapa = `Aguardando o WhatsApp carregar as conversas (${tentativa}/3)`;
      await esperarRecuperacao(3000);
    }
  }

  // Se nenhuma conversa aparecer apos as tentativas, conclui vazio sem chamar
  // getChats(), que rejeita a leitura inteira quando um unico chat esta corrompido.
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
      const mensagens = await buscarMensagensRecuperacaoDireto(
        sessaoAtual.client,
        selecionadas[i].id,
        limitePorConversa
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
        if (!contato || !conteudo) {
          job.ignoradas++;
          if (!contato) job.ignoradasSemContato = Number(job.ignoradasSemContato || 0) + 1;
          if (!conteudo) job.ignoradasSemConteudo = Number(job.ignoradasSemConteudo || 0) + 1;
          continue;
        }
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
      const detalhe = descreverErroRecuperacao(erro);
      if (job.avisos.length < 5) job.avisos.push(detalhe);
      console.warn(`⚠️ [Recuperação:${job.canalId}] conversa ${i + 1}/${selecionadas.length} (${selecionadas[i].id}) falhou: ${detalhe}`);
    }

    job.conversasProcessadas = i + 1;
    if ((i + 1) % 10 === 0) {
      console.log(`🔄 [Recuperação:${job.canalId}] ${i + 1}/${selecionadas.length} conversas | ${job.mensagensAnalisadas} analisadas | ${job.importadas} importadas | ${job.duplicadas} existentes | ${job.ignoradas} ignoradas | ${job.falhas} falhas`);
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
        console.log(`✅ [Recuperação:${job.canalId}] ${job.importadas} importadas, ${job.duplicadas} já existentes, ${job.falhas} falhas, ${job.mensagensAnalisadas} analisadas, ${job.ignoradas} ignoradas (sem contato=${job.ignoradasSemContato || 0}, sem conteúdo=${job.ignoradasSemConteudo || 0})`);
      } catch (erro) {
        job.status = "erro";
        job.etapa = "Recuperação interrompida";
        const detalheErro = descreverErroRecuperacao(erro);
        job.erro = `${job.etapa}: ${detalheErro}`;
        job.finalizadoEm = new Date().toISOString();
        console.error(`❌ [Recuperação:${job.canalId}] etapa=${job.etapa}
${detalheErro}`);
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

  Object.assign(ctx, {
    ehErroChromiumZumbi,
    reconectarCanalSilencioso,
    esperarRecuperacao,
    comTimeoutRecuperacao,
    descreverErroRecuperacao,
    periodoRecuperacao,
    jobRecuperacaoPublico,
    esperarCanalSemMovimento,
    idRecuperadoWebjs,
    dataRecuperadaWebjs,
    tipoMidiaRecuperada,
    conteudoRecuperadoLeve,
    resolverTelefoneLidRecuperacao,
    contatoRecuperadoWebjs,
    mensagensJaSalvasNoPeriodo,
    mensagemRecuperadaJaExiste,
    adicionarMensagemAoIndice,
    atualizarAtendimentoRecuperado,
    salvarRecuperada,
    buscarMensagensRecuperacaoDireto,
    processarJobRecuperacao,
    executarFilaRecuperacao
  });
  return ctx;
};
