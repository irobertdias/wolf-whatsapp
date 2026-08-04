module.exports = function carregar_webjs_manager(ctx) {
  let {
    sessoes,
    Client,
    LocalAuth,
    qrcode,
    fs,
    path,
    crypto,
    AUDIOS_DIR,
    supabase,
    ultimaMensagemAoVivoPorCanal,
    CHROMIUM_PATH,
    formatarNumero,
    normalizarNumero,
    numeroValido,
    sessaoWebjsSalva,
    transcreverAudio,
    obterApiKeyTranscricao,
    salvarMensagem,
    getConfigCanal,
    responderComIA,
    responderComTypebot,
    enviarRespostaWebjs,
    executarFluxo,
    verificarBloqueioManualBot,
    criarErroBotBloqueado
  } = ctx;

function descreverErroMidia(err) {
  if (!err) return "erro desconhecido";
  const partes = [
    err.message,
    err.name,
    err.code ? `code=${err.code}` : null,
    err.status ? `status=${err.status}` : null
  ].filter(Boolean).map(String);
  if (partes.length) return [...new Set(partes)].join(" | ");
  try { return JSON.stringify(err); } catch { return String(err); }
}

function bufferDeMediaKey(valor) {
  if (Buffer.isBuffer(valor)) return valor;
  if (typeof valor === "string") return Buffer.from(valor, "base64");
  if (Array.isArray(valor)) return Buffer.from(valor);
  if (valor?.data && Array.isArray(valor.data)) return Buffer.from(valor.data);
  if (valor instanceof Uint8Array) return Buffer.from(valor);
  return null;
}

function infoHkdfPorTipo(tipo) {
  if (tipo === "image" || tipo === "sticker") return "WhatsApp Image Keys";
  if (tipo === "video") return "WhatsApp Video Keys";
  if (tipo === "audio" || tipo === "ptt") return "WhatsApp Audio Keys";
  if (tipo === "document") return "WhatsApp Document Keys";
  return "WhatsApp Document Keys";
}

async function baixarMediaDireto(msg) {
  const raw = msg.rawData || msg._data || {};
  const mediaKey = bufferDeMediaKey(raw.mediaKey);
  const directPath = raw.directPath || raw.direct_path || "";
  const urlCompleta = raw.deprecatedMms3Url || raw.clientUrl || raw.url
    || (directPath ? (directPath.startsWith("http") ? directPath : `https://mmg.whatsapp.net${directPath}`) : "");

  if (!mediaKey || mediaKey.length !== 32) {
    throw new Error(`mediaKey ausente/inválida (len=${mediaKey?.length || 0})`);
  }
  if (!urlCompleta) throw new Error("directPath/URL da mídia ausente");

  const resposta = await fetch(urlCompleta, {
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0" }
  });
  if (!resposta.ok) throw new Error(`CDN respondeu HTTP ${resposta.status}`);

  const criptografadoComMac = Buffer.from(await resposta.arrayBuffer());
  if (criptografadoComMac.length <= 10) {
    throw new Error(`CDN retornou apenas ${criptografadoComMac.length} bytes`);
  }

  const expandida = Buffer.from(crypto.hkdfSync(
    "sha256",
    mediaKey,
    Buffer.alloc(32),
    Buffer.from(infoHkdfPorTipo(msg.type), "utf8"),
    112
  ));
  const iv = expandida.subarray(0, 16);
  const cipherKey = expandida.subarray(16, 48);
  const macKey = expandida.subarray(48, 80);
  const ciphertext = criptografadoComMac.subarray(0, -10);
  const macRecebido = criptografadoComMac.subarray(-10);
  const macCalculado = crypto.createHmac("sha256", macKey)
    .update(Buffer.concat([iv, ciphertext]))
    .digest()
    .subarray(0, 10);

  if (!crypto.timingSafeEqual(macRecebido, macCalculado)) {
    throw new Error("MAC da mídia inválido");
  }

  const decipher = crypto.createDecipheriv("aes-256-cbc", cipherKey, iv);
  const descriptografado = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]);

  return {
    data: descriptografado.toString("base64"),
    mimetype: raw.mimetype || "application/octet-stream",
    filename: raw.filename || null,
    filesize: descriptografado.length
  };
}

async function baixarMediaComRetry(msg, tentativas = 3) {
  let ultimoErro = null;
  for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
    try {
      const media = await msg.downloadMedia();
      if (media?.data) return media;
      ultimoErro = new Error("WhatsApp retornou mídia vazia");
    } catch (err) {
      ultimoErro = err;
    }
    if (tentativa < tentativas) {
      await new Promise(resolve => setTimeout(resolve, tentativa * 1500));
      try { await msg.reload(); } catch {}
    }
  }
  try {
    const mediaDireta = await baixarMediaDireto(msg);
    console.log(`✅ [Mídia fallback] ${msg.type} baixada e descriptografada diretamente (${mediaDireta.filesize} bytes)`);
    return mediaDireta;
  } catch (erroDireto) {
    throw new Error(
      `biblioteca=${descreverErroMidia(ultimoErro)} | fallbackDireto=${descreverErroMidia(erroDireto)}`
    );
  }
}

function criarSessaoWebjs(config) {
  const canalId = config.canalId;
  const workspaceId = config.workspaceId;

  const sessaoAnterior = sessoes[canalId];
  const statusReutilizavel = ["inicializando", "aguardando_qr", "conectado"].includes(sessaoAnterior?.status);
  if (sessaoAnterior?.tipo === "webjs" && sessaoAnterior.client && !sessaoAnterior.substituida && statusReutilizavel) {
    sessaoAnterior.configIA = { ...(sessaoAnterior.configIA || {}), ...config };
    console.log(`♻️ Canal ${canalId}: sessão WebJS já ${sessaoAnterior.status}; reutilizando a mesma instância`);
    return sessaoAnterior;
  }

  if (sessaoAnterior) sessaoAnterior.substituida = true;
  const encerramentoAnterior = sessaoAnterior?.client
    ? Promise.resolve().then(() => sessaoAnterior.client.destroy()).catch(() => undefined)
    : Promise.resolve();

  sessoes[canalId] = {
    canalId,
    workspaceId,
    tipo: "webjs",
    nome: config.nome,
    client: null,
    status: "inicializando",
    qrCode: null,
    erroInicializacao: null,
    numeroConectado: null,
    configIA: { ...config },
    conversas: {},
    assumidos: new Set()
  };
  const sessao = sessoes[canalId];

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: `canal_${canalId}` }),
    // 🆕 v4.5 — protocolTimeout aumentado de 30s (default) pra 3min. Operações de envio
    //           de mídia/áudio podem demorar quando o Chromium tá ocupado. Sem isso,
    //           qualquer lentidão estourava timeout e gerava o erro "Runtime.callFunctionOn timed out"
    //           que deixava o canal zumbi.
    puppeteer: { executablePath: CHROMIUM_PATH, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--max-old-space-size=512"], headless: true, protocolTimeout: 180000 },
    webVersionCache: { type: "none" }
  });

  // O whatsapp-web.js pode disparar inject() por duas navegacoes quase simultaneas.
  // Serializar impede a corrida check/expose que duplica onQRChangedEvent.
  if (typeof client.inject === "function") {
    const injectOriginal = client.inject.bind(client);
    let filaInject = Promise.resolve();
    client.inject = (...args) => {
      const tarefa = filaInject.catch(() => undefined).then(() => injectOriginal(...args));
      filaInject = tarefa;
      return tarefa;
    };
  }

  const clienteAindaAtual = () =>
    !sessao.substituida &&
    sessoes[canalId] === sessao &&
    sessoes[canalId]?.client === client;

  client.on("qr", async (qr) => { if (!clienteAindaAtual()) return; try { sessao.qrCode = await qrcode.toDataURL(qr); sessao.erroInicializacao = null; sessao.status = "aguardando_qr"; console.log(`📱 QR gerado para canal ${canalId} (${config.nome})`); } catch (e) {} });
  client.on("authenticated", () => { if (!clienteAindaAtual()) return; console.log(`🔐 Canal ${canalId} autenticado!`); });

  client.on("ready", async () => {
    if (!clienteAindaAtual()) return;
    sessao.status = "conectado"; sessao.qrCode = null; sessao.erroInicializacao = null;
    let tentativas = 0;
    while (!client.info?.wid?.user && tentativas < 17) {
      await new Promise(r => setTimeout(r, 300));
      tentativas++;
    }
    try {
      const numeroReal = client.info?.wid?.user;
      sessao.numeroConectado = numeroReal ? `+${numeroReal}` : "Conectado";
      if (!numeroReal) console.warn(`⚠️ Canal ${canalId}: client.info.wid.user não disponível após 5s — gravando fallback`);
    } catch (e) { sessao.numeroConectado = "Conectado"; }
    if (!clienteAindaAtual()) return;
    const configNova = await getConfigCanal(canalId); if (configNova) sessao.configIA = configNova;
    if (!clienteAindaAtual()) return;
    console.log(`✅ Canal ${canalId} (${config.nome}) conectado! Número: ${sessao.numeroConectado} | Modo: ${sessao.configIA.modo}`);
    await ctx.atualizarStatusCanal(canalId, "conectado", sessao.numeroConectado);
  });

  client.on("auth_failure", async () => {
    if (!clienteAindaAtual()) {
      console.log(`Evento auth_failure ignorado para instância antiga do canal ${canalId}`);
      return;
    }
    sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null;
    ctx.autoReconnectUltimaTentativa[canalId] = Date.now();
    console.log(`❌ Falha auth canal ${canalId} — pausando auto-reconexão por 5min para evitar loop`);
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");
  });

  client.on("disconnected", async (reason) => {
    if (!clienteAindaAtual()) {
      console.log(`Evento disconnected ignorado para instância antiga do canal ${canalId}: ${reason || "UNKNOWN"}`);
      return;
    }
    const motivo = String(reason || "UNKNOWN").toUpperCase();
    const motivosTerminais = ["LOGOUT", "CONFLICT", "UNPAIRED", "BANNED", "UNLAUNCHED"];
    const ehTerminal = motivosTerminais.some(m => motivo.includes(m));
    sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null;
    console.log(`❌ Canal ${canalId} desconectado! Motivo: ${reason} ${ehTerminal ? "(TERMINAL — destruindo)" : "(TRANSIENTE — aguardando reconexão automática)"}`);
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");
    if (ehTerminal) {
      try { await client.destroy(); } catch (e) {}
      ctx.autoReconnectUltimaTentativa[canalId] = Date.now();
    } else if (sessaoWebjsSalva(canalId)) {
      setTimeout(() => {
        ctx.reconectarCanalSilencioso(canalId, `evento disconnected transitório: ${reason || "UNKNOWN"}`).catch(() => {});
      }, 8000);
    }
  });

  client.on("message", async (msg) => {
    if (!clienteAindaAtual()) return;

    // SEGURANÇA MULTI-TENANT: o WhatsApp usado para higienizar listas não é
    // um canal de atendimento. Mensagens recebidas por essa conta jamais
    // podem criar lead, salvar mídia, executar fluxo ou responder ao contato.
    // A decisão usa o marcador persistido no banco, nunca o nome do canal.
    const canalSomenteValidacao =
      sessao.configIA?.somenteValidacaoNumeros === true ||
      (Array.isArray(sessao.configIA?.modulos) && sessao.configIA.modulos.includes("validacao_numeros"));
    if (canalSomenteValidacao) {
      console.log(`[Validação de números] Canal ${canalId}: mensagem recebida ignorada (canal exclusivo de consulta)`);
      return;
    }

    if (!numeroValido(msg.from) || msg.fromMe) return;
    ultimaMensagemAoVivoPorCanal.set(Number(canalId), Date.now());
    const numeroRaw = msg.from;
    let numeroLimpo = normalizarNumero(numeroRaw);
    if (!numeroLimpo) return;
    let texto = msg.body || "";
    let nomeContato = formatarNumero(numeroRaw);

    // ═══════════════════════════════════════════════════════════════════════
    // 🆕 FIX LID ROBUSTO — resolve phone real em CASCATA, NUNCA descarta msg
    // ═══════════════════════════════════════════════════════════════════════
    const ehLid = numeroRaw.includes("@lid");
    const suspeitoLid = ehLid || numeroLimpo.length > 13;

    if (suspeitoLid) {
      let phoneReal = null;
      let metodoUsado = null;

      // ─── Estratégia 1: msg.getContact() → contact.number ─
      try {
        const contact = await msg.getContact();
        if (contact) {
          nomeContato = contact.pushname || contact.name || nomeContato;
          if (contact.number && /^\d{10,13}$/.test(contact.number)) {
            phoneReal = contact.number;
            metodoUsado = "contact.number";
          }
          else if (contact.id?._serialized?.endsWith("@c.us")) {
            const cand = normalizarNumero(contact.id._serialized);
            if (cand && cand.length >= 10 && cand.length <= 13) {
              phoneReal = cand;
              metodoUsado = "contact.id._serialized";
            }
          }
        }
      } catch (e) { /* segue */ }

      // ─── Estratégia 2: client.getContactById ─
      if (!phoneReal) {
        try {
          const c2 = await client.getContactById(numeroRaw);
          if (c2?.number && /^\d{10,13}$/.test(c2.number)) {
            phoneReal = c2.number;
            metodoUsado = "getContactById.number";
            if (!nomeContato || nomeContato.startsWith("+")) {
              nomeContato = c2.pushname || c2.name || nomeContato;
            }
          } else if (c2?.id?._serialized?.endsWith("@c.us")) {
            const cand = normalizarNumero(c2.id._serialized);
            if (cand && cand.length >= 10 && cand.length <= 13) {
              phoneReal = cand;
              metodoUsado = "getContactById._serialized";
            }
          }
        } catch (e) { /* segue */ }
      }

      // ─── Estratégia 3: Store via puppeteer ─
      if (!phoneReal) {
        try {
          const resultado = await client.pupPage.evaluate((lidJid) => {
            try {
              const store = window.Store || window.WWebJS?.Store || null;
              if (!store) return null;
              const contactStore = store.Contact || store.ContactCollection;
              if (contactStore?.get) {
                const c = contactStore.get(lidJid);
                if (c) {
                  if (c.phoneNumber) return c.phoneNumber;
                  if (c.id?._serialized?.endsWith("@c.us")) return c.id._serialized.split("@")[0];
                }
              }
              const lidStore = store.LidToPhoneNumber || store.LidStore;
              if (lidStore?.get) {
                const mapped = lidStore.get(lidJid);
                if (mapped) return mapped;
              }
              return null;
            } catch (e) { return null; }
          }, numeroRaw);
          if (resultado) {
            const cand = String(resultado).replace(/\D/g, "");
            if (cand.length >= 10 && cand.length <= 13) {
              phoneReal = cand;
              metodoUsado = "pupPage.Store";
            }
          }
        } catch (e) { /* segue */ }
      }

      // ─── Estratégia 4: msg.author ─
      if (!phoneReal && msg.author) {
        const cand = normalizarNumero(msg.author);
        if (cand && cand.length >= 10 && cand.length <= 13 && !msg.author.includes("@lid")) {
          phoneReal = cand;
          metodoUsado = "msg.author";
        }
      }

      // ─── Aplica resultado ─
      if (phoneReal && phoneReal !== numeroLimpo) {
        console.log(`🔄 [Canal:${canalId}] LID ${numeroLimpo} → phone real ${phoneReal} (via ${metodoUsado})`);
        numeroLimpo = phoneReal;
        if (!nomeContato || nomeContato.startsWith("+") || nomeContato === formatarNumero(numeroRaw)) {
          nomeContato = formatarNumero(phoneReal);
        }
      } else if (ehLid) {
        console.warn(`⚠️ [Canal:${canalId}] LID ${numeroLimpo} não resolvido — salva mesmo assim, retry agendado`);
        setTimeout(async () => {
          try {
            const c3 = await client.getContactById(numeroRaw);
            const phone = c3?.number || (c3?.id?._serialized?.endsWith("@c.us") ? normalizarNumero(c3.id._serialized) : null);
            if (phone && /^\d{10,13}$/.test(phone)) {
              console.log(`🔁 [Canal:${canalId}] Retry LID ${numeroLimpo} → ${phone} (pós-delay)`);
              await supabase.from("atendimentos").update({ numero: phone, nome: c3.pushname || c3.name || formatarNumero(phone) })
                .eq("numero", numeroLimpo).eq("workspace_id", workspaceId).eq("canal_id", canalId);
              await supabase.from("mensagens").update({ numero: phone })
                .eq("numero", numeroLimpo).eq("workspace_id", workspaceId).eq("canal_id", canalId);
            }
          } catch (e) { console.error(`❌ Retry LID falhou:`, e.message); }
        }, 8000);
      }
    } else {
      try {
        const contact = await msg.getContact();
        nomeContato = contact.pushname || contact.name || nomeContato;
      } catch (e) {}
    }

    const numeroReal = numeroLimpo;

    // ═══════════════════════════════════════════════════════════════════════
    // 🆕 FIX MÍDIA — antes só tratava áudio. Agora trata TODOS os tipos de mídia
    // que o cliente manda: imagem, vídeo, documento (PDF/Excel/Word/etc), sticker.
    // ═══════════════════════════════════════════════════════════════════════
    // Lógica:
    //   - Áudio (ptt/audio) → [audio:filename] (mesma lógica de antes)
    //   - Imagem → [img:filename] + legenda se tiver
    //   - Vídeo → [video:filename] + legenda
    //   - Documento (PDF, Excel, Word, etc) → [file:filename] + legenda
    //   - Sticker → [img:filename] (renderiza como imagem no front)
    //   - Texto puro → segue normal
    //   - Sem mídia E sem texto → ignora (msg vazia/inválida do WhatsApp)
    if (msg.hasMedia && (msg.type === "ptt" || msg.type === "audio")) {
      try {
        const media = await baixarMediaComRetry(msg);
        if (media && media.data) {
          const mimetype = (media.mimetype || "audio/ogg").toLowerCase();
          const ext = mimetype.includes("mpeg") ? "mp3" : mimetype.includes("wav") ? "wav" : mimetype.includes("mp4") ? "m4a" : "ogg";
          const filename = `audio_${canalId}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
          const filepath = path.join(AUDIOS_DIR, filename);
          fs.writeFileSync(filepath, Buffer.from(media.data, "base64"));

          // 🆕 TRANSCRIÇÃO AUTOMÁTICA — converte áudio em texto pra fluxo/IA processar.
          // Usa a apiKey do canal (configIA.apiKey) se for OpenAI/GPT, senão a key global do .env.
          const openaiKey = await obterApiKeyTranscricao({ ...(sessao.configIA || {}), workspaceId: sessao.workspaceId });
          const audioTranscricao = await transcreverAudio(filepath, openaiKey);
          if (audioTranscricao) {
            // Formato combinado: [audio:filename]\n📝 transcrição
            // Front renderiza player + transcrição. Bot/IA recebem só a transcrição.
            texto = `[audio:${filename}]\n📝 ${audioTranscricao}`;
            console.log(`🎤➡️📝 [Canal:${canalId}] Áudio de ${nomeContato}: ${filename} | Transcrição: "${audioTranscricao.substring(0, 80)}"`);
          } else {
            texto = `[audio:${filename}]`;
            console.log(`🎤 [Canal:${canalId}] Áudio de ${nomeContato}: ${filename} (sem transcrição)`);
          }
        } else { return; }
      } catch (err) { console.error(`❌ [Canal:${canalId}] Erro áudio:`, descreverErroMidia(err)); return; }
    } else if (msg.hasMedia && (msg.type === "image" || msg.type === "video" || msg.type === "document" || msg.type === "sticker")) {
      // 🆕 Mídia visual/documento — baixa e salva pra renderizar no front
      try {
        const media = await baixarMediaComRetry(msg);
        if (media && media.data) {
          const mimetype = (media.mimetype || "application/octet-stream").toLowerCase();

          // Determina extensão pela mimetype OU pelo nome do arquivo (documentos têm .filename)
          let ext = "bin";
          if (msg.type === "image") ext = mimetype.includes("png") ? "png" : mimetype.includes("webp") ? "webp" : mimetype.includes("gif") ? "gif" : "jpg";
          else if (msg.type === "video") ext = mimetype.includes("webm") ? "webm" : mimetype.includes("ogg") ? "ogv" : mimetype.includes("avi") ? "avi" : "mp4";
          else if (msg.type === "sticker") ext = mimetype.includes("webp") ? "webp" : "png";
          else if (msg.type === "document") {
            // Documento: tenta pegar a extensão do filename original (PDF, Excel, etc)
            const origName = media.filename || msg._data?.filename || "";
            const m = origName.match(/\.([a-z0-9]{2,5})$/i);
            if (m) ext = m[1].toLowerCase();
            else if (mimetype.includes("pdf")) ext = "pdf";
            else if (mimetype.includes("spreadsheet") || mimetype.includes("excel")) ext = "xlsx";
            else if (mimetype.includes("word")) ext = "docx";
            else if (mimetype.includes("zip")) ext = "zip";
            else ext = "bin";
          }

          // Nome final: pra documentos preserva o nome original (sanitizado), pras outras mídias gera nome único
          let filename;
          if (msg.type === "document") {
            const origName = media.filename || msg._data?.filename || `documento.${ext}`;
            const safe = origName.replace(/[^\w.\-]/g, "_");
            filename = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safe}`;
          } else {
            filename = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
          }

          const filepath = path.join(AUDIOS_DIR, filename);
          fs.writeFileSync(filepath, Buffer.from(media.data, "base64"));

          // Prefixo do front: img/video/file
          const prefixo = (msg.type === "image" || msg.type === "sticker") ? "img"
                         : msg.type === "video" ? "video"
                         : "file"; // document
          // Legenda do WhatsApp vem em msg.body (caption)
          const legenda = msg.body || "";
          texto = legenda ? `[${prefixo}:${filename}]\n${legenda}` : `[${prefixo}:${filename}]`;

          const tamanhoKB = (Buffer.from(media.data, "base64").length / 1024).toFixed(1);
          console.log(`📎 [Canal:${canalId}] ${msg.type} de ${nomeContato}: ${filename} (${tamanhoKB}KB)${legenda ? ` legenda="${legenda.substring(0,40)}"` : ""}`);
        } else {
          console.warn(`⚠️ [Canal:${canalId}] ${msg.type} de ${nomeContato} sem dados — ignorando`);
          return;
        }
      } catch (err) {
        console.error(`❌ [Canal:${canalId}] Erro ao baixar ${msg.type}:`, descreverErroMidia(err));
        return;
      }
    } else if (!texto) return;

    console.log(`📩 [Canal:${canalId}/${sessao.nome}] ${nomeContato}: ${texto.substring(0, 60)}`);
    const configAtual = await getConfigCanal(canalId); if (configAtual) sessao.configIA = configAtual;
    const __resBloq = await salvarMensagem(
      workspaceId,
      canalId,
      sessao.configIA.fila,
      numeroReal,
      texto,
      "cliente",
      nomeContato,
      ctx.idRecuperadoWebjs(canalId, msg)
    );
    if (__resBloq && __resBloq.bloqueado) { console.log(`🔒 [Canal:${canalId}] ${numeroReal} bloqueado — automação parada`); return; }
    if (__resBloq && __resBloq.duplicada) { console.log(`⏭️ [Canal:${canalId}] ${numeroReal} mensagem duplicada — ignorando reentrega`); return; }

    const bloqueioManual = await verificarBloqueioManualBot(workspaceId, canalId, numeroReal);
    if (bloqueioManual.bloqueado) {
      console.log(`[Parar BOT] WebJS bloqueado: canal=${canalId} numero=${numeroReal}`);
      return;
    }

    if (sessao.configIA.pararSeAtendente) {
      const numerosAtendimento = typeof ctx.variantesNumeroCliente === "function"
        ? ctx.variantesNumeroCliente(numeroReal)
        : [numeroReal];
      const { data: at } = await supabase.from("atendimentos")
        .select("id, atendente, status")
        .eq("workspace_id", workspaceId)
        .eq("canal_id", canalId)
        .in("numero", numerosAtendimento)
        .in("status", ["pendente", "aberto", "em_atendimento"])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();

      const modoAtual = sessao.configIA.modo || "nenhum";
      const textoLower = String(texto).toLowerCase().trim();
      if (textoLower === "/reiniciar" || textoLower === "/menu" || textoLower === "reiniciar atendimento") {
        liberarBotParado(workspaceId, canalId, numeroReal);
        if (at) {
          await supabase.from("atendimentos").update({
            atendente: "BOT",
            bloqueado_ia: false,
            bloqueado_fluxo: false,
            bloqueado_typebot: false,
            bloqueado_ate: null,
          }).eq("id", at.id);
        }
        if (modoAtual === "ia") {
          await supabase.from("ia_historico").delete()
            .eq("workspace_id", workspaceId).eq("canal_id", canalId).in("numero", numerosAtendimento);
        }
        if (modoAtual === "fluxo" && typeof ctx.finalizarSessaoFluxo === "function") {
          await ctx.finalizarSessaoFluxo(workspaceId, numeroReal, canalId);
        }
      } else if (at?.atendente === "Humano") {
        console.log(`[Canal:${canalId}] Humano assumiu - automacao parada`);
        return;
      } else if (at?.atendente && at.atendente !== "BOT") {
        console.log(`[Canal:${canalId}] bot em paralelo com atendente ${at.atendente}`);
      }
    }

    // Audio transcrito segue como texto para o motor.
    let textoParaBot = texto;
    if (texto.startsWith("[audio:")) {
      const match = texto.match(/\[audio:[^\]]+\]\n📝 (.+)$/s);
      if (match) {
        textoParaBot = match[1].trim(); // só a transcrição vai pro bot
        console.log(`🎤 [Canal:${canalId}] Passando transcrição pro bot: "${textoParaBot.substring(0, 60)}"`);
      } else {
        console.log(`🎤 [Canal:${canalId}] Áudio sem transcrição — automação parada`);
        return;
      }
    }

    const garantirBotAtivo = async () => {
      const controle = await verificarBloqueioManualBot(workspaceId, canalId, numeroReal);
      if (controle.bloqueado) throw criarErroBotBloqueado(workspaceId, canalId, numeroReal);
    };
    const fnEnviar = async (resposta) => {
      await garantirBotAtivo();
      const enviado = await enviarRespostaWebjs(client, msg, resposta, numeroReal);
      if (enviado) await salvarMensagem(workspaceId, canalId, sessao.configIA.fila, numeroReal, resposta, "bot", nomeContato);
    };
    const modo = sessao.configIA.modo || "nenhum";
    console.log(`⚙️ [Canal:${canalId}] Modo: ${modo} | IA: ${sessao.configIA.ia} | ApiKey: ${sessao.configIA.apiKey ? "✅" : "❌"}`);
    const fluxoPendente = typeof ctx.buscarSessaoFluxo === "function" ? await ctx.buscarSessaoFluxo(workspaceId, canalId, numeroReal) : null;
    try {
      if (fluxoPendente?.aguardando_input) await ctx.executarFluxo(workspaceId, canalId, numeroReal, textoParaBot, fnEnviar, fluxoPendente.fluxo_id, { canalTipo: "webjs" });
      else if (modo === "fluxo") await ctx.executarFluxo(workspaceId, canalId, numeroReal, textoParaBot, fnEnviar, sessao.configIA.fluxoId, { canalTipo: "webjs" });
      else if (modo === "ia" && sessao.configIA.apiKey) { const resposta = await responderComIA(sessao, numeroReal, textoParaBot, workspaceId, canalId); if (resposta) await fnEnviar(resposta); }
      // 🆕 TYPEBOT — recebe lista de mensagens, envia uma a uma pelo WhatsApp
      else if (modo === "typebot" && sessao.configIA.typebot_url) {
        const respostas = await responderComTypebot(sessao, workspaceId, canalId, numeroReal, textoParaBot);
        for (const r of respostas) {
          if (r) await fnEnviar(r);
        }
      }
    } catch (error) {
      if (error?.code === "BOT_BLOQUEADO") {
        console.log(`[Parar BOT] envio WebJS cancelado: ${error.message}`);
        return;
      }
      throw error;
    }
  });

  sessao.client = client;
  sessao.inicializacaoPromise = (async () => {
    await encerramentoAnterior;
    if (sessaoAnterior?.client) await new Promise(resolve => setTimeout(resolve, 350));
    if (!clienteAindaAtual()) return;
    await client.initialize();
  })().catch(async e => {
    if (!clienteAindaAtual()) return;
    sessao.status = "desconectado";
    sessao.erroInicializacao = e.message || String(e);
    console.error(`Erro init canal ${canalId}:`, e.message);
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");
  });
  return sessao;
}

// ─── CRIAÇÃO DE SESSÃO WABA ───────────────────────────────────────────────────

  Object.assign(ctx, {
    criarSessaoWebjs
  });
  return ctx;
};
