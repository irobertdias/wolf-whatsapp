module.exports = function carregar_midias(ctx) {
  let {
    formatarErroMetaWaba,
    sessoes,
    MessageMedia,
    fs,
    path,
    execSync,
    AUDIOS_DIR,
    multer,
    app,
    upload,
    supabase,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    sessaoWebjsSalva,
    getConfigCanal,
    enviarTemplateWaba,
    criarSessaoWebjs,
    ehErroChromiumZumbi,
    reconectarCanalSilencioso,
    criarSessaoWaba
  } = ctx;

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
  return ctx;
};
