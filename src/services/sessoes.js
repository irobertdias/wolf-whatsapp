module.exports = function carregar_sessoes(ctx) {
  let {
    Client,
    LocalAuth,
    qrcode,
    fs,
    path,
    AUDIOS_DIR,
    supabase,
    sessoes,
    ultimaMensagemAoVivoPorCanal,
    CHROMIUM_PATH,
    transcreverAudio,
    formatarNumero,
    normalizarNumero,
    numeroValido,
    sessaoWebjsSalva,
    atualizarStatusCanal,
    autoReconnectUltimaTentativa,
    salvarMensagem,
    getConfigCanal,
    responderComIA,
    responderComTypebot,
    enviarRespostaWebjs,
    executarFluxo
  } = ctx;

function criarSessaoWebjs(config) {
  const canalId = config.canalId;
  const workspaceId = config.workspaceId;

  if (sessoes[canalId]?.client) { try { sessoes[canalId].client.destroy(); } catch (e) {} }

  sessoes[canalId] = {
    canalId,
    workspaceId,
    tipo: "webjs",
    nome: config.nome,
    client: null,
    status: "inicializando",
    qrCode: null,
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

  client.on("qr", async (qr) => { try { sessao.qrCode = await qrcode.toDataURL(qr); sessao.status = "aguardando_qr"; console.log(`📱 QR gerado para canal ${canalId} (${config.nome})`); } catch (e) {} });
  client.on("authenticated", () => { console.log(`🔐 Canal ${canalId} autenticado!`); });

  client.on("ready", async () => {
    sessao.status = "conectado"; sessao.qrCode = null;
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
    const configNova = await getConfigCanal(canalId); if (configNova) sessao.configIA = configNova;
    console.log(`✅ Canal ${canalId} (${config.nome}) conectado! Número: ${sessao.numeroConectado} | Modo: ${sessao.configIA.modo}`);
    await atualizarStatusCanal(canalId, "conectado", sessao.numeroConectado);
  });

  client.on("auth_failure", async () => {
    sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null;
    autoReconnectUltimaTentativa[canalId] = Date.now();
    console.log(`❌ Falha auth canal ${canalId} — pausando auto-reconexão por 5min para evitar loop`);
    await atualizarStatusCanal(canalId, "desconectado", "");
  });

  client.on("disconnected", async (reason) => {
    const motivo = String(reason || "UNKNOWN").toUpperCase();
    const motivosTerminais = ["LOGOUT", "CONFLICT", "UNPAIRED", "BANNED", "UNLAUNCHED"];
    const ehTerminal = motivosTerminais.some(m => motivo.includes(m));
    sessao.status = "desconectado"; sessao.qrCode = null; sessao.numeroConectado = null;
    console.log(`❌ Canal ${canalId} desconectado! Motivo: ${reason} ${ehTerminal ? "(TERMINAL — destruindo)" : "(TRANSIENTE — aguardando reconexão automática)"}`);
    await atualizarStatusCanal(canalId, "desconectado", "");
    if (ehTerminal) {
      try { await client.destroy(); } catch (e) {}
      autoReconnectUltimaTentativa[canalId] = Date.now();
    } else if (sessaoWebjsSalva(canalId)) {
      setTimeout(() => {
        ctx.reconectarCanalSilencioso(canalId, `evento disconnected transitório: ${reason || "UNKNOWN"}`).catch(() => {});
      }, 8000);
    }
  });

  client.on("message", async (msg) => {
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
        const media = await msg.downloadMedia();
        if (media && media.data) {
          const mimetype = (media.mimetype || "audio/ogg").toLowerCase();
          const ext = mimetype.includes("mpeg") ? "mp3" : mimetype.includes("wav") ? "wav" : mimetype.includes("mp4") ? "m4a" : "ogg";
          const filename = `audio_${canalId}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
          const filepath = path.join(AUDIOS_DIR, filename);
          fs.writeFileSync(filepath, Buffer.from(media.data, "base64"));

          // 🆕 TRANSCRIÇÃO AUTOMÁTICA — converte áudio em texto pra fluxo/IA processar.
          // Usa a apiKey do canal (configIA.apiKey) se for OpenAI/GPT, senão a key global do .env.
          const openaiKey = (sessao.configIA?.ia === "gpt" && sessao.configIA?.apiKey)
            ? sessao.configIA.apiKey
            : (process.env.OPENAI_API_KEY || "");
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
      } catch (err) { console.error(`❌ [Canal:${canalId}] Erro áudio:`, err.message); return; }
    } else if (msg.hasMedia && (msg.type === "image" || msg.type === "video" || msg.type === "document" || msg.type === "sticker")) {
      // 🆕 Mídia visual/documento — baixa e salva pra renderizar no front
      try {
        const media = await msg.downloadMedia();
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
        console.error(`❌ [Canal:${canalId}] Erro ao baixar ${msg.type}:`, err.message);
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

    if (sessao.configIA.pararSeAtendente) {
      const { data: at } = await supabase.from("atendimentos")
        .select("atendente, status, bloqueado_fluxo, bloqueado_ia, bloqueado_typebot")
        .eq("numero", numeroReal).eq("workspace_id", workspaceId).eq("canal_id", canalId)
        .in("status", ["pendente", "aberto", "em_atendimento"])
        .order("created_at", { ascending: false }).limit(1).maybeSingle();

      const modoAtual = sessao.configIA.modo || "nenhum";

      // 🆕 Cliente pode digitar /reiniciar pra começar de novo (desbloqueia bot)
      const textoLower = String(texto).toLowerCase().trim();
      if (textoLower === "/reiniciar" || textoLower === "/menu" || textoLower === "reiniciar atendimento") {
        console.log(`🔄 [Canal:${canalId}] Cliente ${numeroReal} pediu /reiniciar — desbloqueando bot e limpando histórico IA`);
        if (at) {
          await supabase.from("atendimentos").update({
            bloqueado_ia: false, bloqueado_fluxo: false, bloqueado_typebot: false,
          }).eq("id", at.id);
        }
        // Limpa histórico IA pra começar do zero
        if (modoAtual === "ia") {
          await supabase.from("ia_historico").delete()
            .eq("workspace_id", workspaceId).eq("canal_id", canalId).eq("numero", numeroReal);
        }
        // Limpa sessão fluxo
        if (modoAtual === "fluxo") {
          await supabase.from("fluxo_sessoes").update({ status: "finalizado" })
            .eq("workspace_id", workspaceId).eq("numero", numeroReal).eq("status", "ativo");
        }
        // Continua o fluxo normal pra responder a próxima mensagem do início
      }

      if (at) {
        if (at.status === "resolvido") { console.log(`✅ Canal ${canalId}: atendimento resolvido — automação parada`); return; }
        if (at.atendente === "Humano") { console.log(`👤 Canal ${canalId}: assumido por Humano — automação parada`); return; }
        if (at.bloqueado_fluxo && modoAtual === "fluxo") { console.log(`🚫 Canal ${canalId}: fluxo bloqueado pelo atendente`); return; }
        if (at.bloqueado_ia && modoAtual === "ia") { console.log(`🚫 Canal ${canalId}: IA bloqueada pelo atendente`); return; }
        // 🆕 Typebot tb tem bloqueio (atendente clicou "parar bot")
        if (at.bloqueado_typebot && modoAtual === "typebot") { console.log(`🚫 Canal ${canalId}: Typebot bloqueado pelo atendente`); return; }
        if (at.atendente && at.atendente !== "BOT") {
          console.log(`🤝 Canal ${canalId}: bot respondendo em paralelo (atendente=${at.atendente} aguarda pra assumir)`);
        }
      }
    }

    // 🆕 ÁUDIO TRANSCRITO — se tiver transcrição, passa o TEXTO pro fluxo/IA/typebot.
    // Se não tem (Whisper falhou, sem key, ou áudio muito curto), volta ao comportamento
    // antigo: parar a automação (atendente humano vê o player e responde manualmente).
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

    const fnEnviar = async (resposta) => { const enviado = await enviarRespostaWebjs(client, msg, resposta, numeroReal); if (enviado) await salvarMensagem(workspaceId, canalId, sessao.configIA.fila, numeroReal, resposta, "bot", nomeContato); };
    const modo = sessao.configIA.modo || "nenhum";
    console.log(`⚙️ [Canal:${canalId}] Modo: ${modo} | IA: ${sessao.configIA.ia} | ApiKey: ${sessao.configIA.apiKey ? "✅" : "❌"}`);
    if (modo === "fluxo") await executarFluxo(workspaceId, canalId, numeroReal, textoParaBot, fnEnviar, sessao.configIA.fluxoId, { canalTipo: "webjs" });
    else if (modo === "ia" && sessao.configIA.apiKey) { const resposta = await responderComIA(sessao, numeroReal, textoParaBot, workspaceId, canalId); if (resposta) await fnEnviar(resposta); }
    // 🆕 TYPEBOT — recebe lista de mensagens, envia uma a uma pelo WhatsApp
    else if (modo === "typebot" && sessao.configIA.typebot_url) {
      const respostas = await responderComTypebot(sessao, workspaceId, canalId, numeroReal, textoParaBot);
      for (const r of respostas) {
        if (r) await fnEnviar(r);
      }
    }
  });

  sessao.client = client;
  client.initialize().catch(async e => { sessao.status = "desconectado"; console.error(`Erro init canal ${canalId}:`, e.message); await atualizarStatusCanal(canalId, "desconectado", ""); });
  return sessao;
}

// ─── CRIAÇÃO DE SESSÃO WABA ───────────────────────────────────────────────────

function criarSessaoWaba(config) {
  const canalId = config.canalId;
  sessoes[canalId] = {
    canalId,
    workspaceId: config.workspaceId,
    tipo: "waba",
    nome: config.nome,
    client: null,
    status: "conectado",
    qrCode: null,
    numeroConectado: config.numero,
    configIA: { ...config },
    conversas: {},
    assumidos: new Set()
  };
  console.log(`🔗 Canal WABA ${canalId} (${config.nome}) carregado`);
  return sessoes[canalId];
}

// ═══════════════════════════════════════════════════════════════════════
// 🔒 HELPERS DE VALIDAÇÃO MULTI-TENANT
// ═══════════════════════════════════════════════════════════════════════
// Cada helper verifica se o recurso (canal, template, conexão VOIP, disparo,
// ligação) pertence ao workspaceId enviado pelo frontend. Se não bater, retorna
// erro pra rota sem permitir o update/delete/leak.
//
// Antes desses helpers, vários endpoints aceitavam só o id do recurso e operavam
// sem confirmar workspace — atacante via DevTools podia mexer em recursos
// alheios passando IDs descobertos. Agora cada operação é verificada.
// ═══════════════════════════════════════════════════════════════════════

async function validarCanalDoWorkspace(canalId, workspaceId) {
  if (!canalId || !workspaceId) return { ok: false, motivo: "canalId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("conexoes").select("id, workspace_id").eq("id", canalId).maybeSingle();
    if (!data) return { ok: false, motivo: "canal não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a canal ${canalId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "canal não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando canal: " + e.message }; }
}

async function validarTemplateDoWorkspace(templateId, workspaceId) {
  if (!templateId || !workspaceId) return { ok: false, motivo: "templateId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("templates_waba").select("id, workspace_id, canal_id, meta_template_name, meta_template_id, idioma, waba_id").eq("id", templateId).maybeSingle();
    if (!data) return { ok: false, motivo: "template não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a template ${templateId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "template não pertence a este workspace" };
    }
    return { ok: true, template: data };
  } catch (e) { return { ok: false, motivo: "erro validando template: " + e.message }; }
}

async function validarConexaoVoipDoWorkspace(conexaoId, workspaceId) {
  if (!conexaoId || !workspaceId) return { ok: false, motivo: "conexaoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("conexoes_voip").select("*").eq("id", conexaoId).maybeSingle();
    if (!data) return { ok: false, motivo: "conexão VOIP não encontrada" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a conexão VOIP ${conexaoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "conexão VOIP não pertence a este workspace" };
    }
    return { ok: true, conexao: data };
  } catch (e) { return { ok: false, motivo: "erro validando conexão VOIP: " + e.message }; }
}

async function validarDisparoDoWorkspace(disparoId, workspaceId) {
  if (!disparoId || !workspaceId) return { ok: false, motivo: "disparoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("disparos").select("id, workspace_id").eq("id", disparoId).maybeSingle();
    if (!data) return { ok: false, motivo: "disparo não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a disparo ${disparoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "disparo não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando disparo: " + e.message }; }
}

async function validarLigacaoDoWorkspace(ligacaoId, workspaceId) {
  if (!ligacaoId || !workspaceId) return { ok: false, motivo: "ligacaoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("ligacoes").select("id, workspace_id").eq("id", ligacaoId).maybeSingle();
    if (!data) return { ok: false, motivo: "ligação não encontrada" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a ligação ${ligacaoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "ligação não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando ligação: " + e.message }; }
}

// ─── ROTAS BÁSICAS ───────────────────────────────────────────────────────────


  Object.assign(ctx, {
    criarSessaoWebjs,
    criarSessaoWaba,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    validarConexaoVoipDoWorkspace,
    validarDisparoDoWorkspace,
    validarLigacaoDoWorkspace
  });
  return ctx;
};
