module.exports = function carregar_mensagens_routes(ctx) {
  let {
    sessoes,
    app,
    supabase,
    validarCanalDoWorkspace,
    sessaoWebjsSalva,
    getConfigCanal,
    enviarMensagemWaba,
    enviarTextoWebjs,
    finalizarSessaoFluxo,
    criarSessaoWebjs,
    ehErroChromiumZumbi,
    reconectarCanalSilencioso,
    criarSessaoWaba,
    normalizarHorasBloqueioPosFinalizacao
  } = ctx;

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

  const updatePatch = { status: "resolvido", bloqueado_contato: false, bloqueado_ate: null, atendente_finalizou: null };

  if (ehFinalizacaoHumana) {
    try {
      // Pega config de horas do workspace (default 24h)
      const { data: ws, error: erroConfigBloqueio } = await supabase.from("workspaces")
        .select("bloqueio_pos_finalizacao_horas").eq("username", workspaceId).maybeSingle();
      if (erroConfigBloqueio) throw erroConfigBloqueio;
      const horas = typeof normalizarHorasBloqueioPosFinalizacao === "function"
        ? normalizarHorasBloqueioPosFinalizacao(ws?.bloqueio_pos_finalizacao_horas, 0)
        : Math.max(0, Number(ws?.bloqueio_pos_finalizacao_horas) || 0);
      console.log(`[Bloqueio Config] workspace=${workspaceId} salvo=${ws?.bloqueio_pos_finalizacao_horas ?? "ausente"} efetivo=${horas}h`);

      if (horas > 0) {
        // Calcula timestamp futuro
        const bloqueadoAte = new Date(Date.now() + horas * 60 * 60 * 1000).toISOString();
        updatePatch.bloqueado_contato = true;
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

    let providerMessageId = null;

    if (sessao.tipo === "waba") {
      try {
        const respostaWaba = await enviarMensagemWaba(sessao.configIA, numeroSanitizado, mensagem);
        providerMessageId = respostaWaba?.messages?.[0]?.id || null;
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
      providerMessageId = resEnvio.messageId || null;
    }
    await supabase.from("mensagens").insert([{ numero: numeroSanitizado, mensagem, de: "humano", workspace_id: sessao.workspaceId, canal_id: canalId, provider_message_id: providerMessageId }]);
    res.json({ success: true, canal: sessao.tipo, providerMessageId });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});


app.post("/apagar-mensagem", async (req, res) => {
  const { mensagemId, canalId, workspaceId } = req.body || {};
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigat\u00f3rio (seguran\u00e7a multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigat\u00f3rio (seguran\u00e7a multi-tenant)" });
  if (!mensagemId) return res.status(400).json({ success: false, error: "mensagemId obrigat\u00f3rio" });

  const validacao = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!validacao.ok) return res.status(403).json({ success: false, error: validacao.motivo });

  try {
    const { data: registro, error: erroBusca } = await supabase
      .from("mensagens")
      .select("id, de, canal_id, workspace_id, provider_message_id")
      .eq("id", mensagemId)
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .single();

    if (erroBusca || !registro) return res.status(404).json({ success: false, error: "Mensagem n\u00e3o encontrada neste atendimento." });
    if (registro.de === "cliente" || registro.de === "sistema") {
      return res.status(403).json({ success: false, error: "S\u00f3 \u00e9 poss\u00edvel apagar mensagens enviadas pela empresa." });
    }

    const sessao = sessoes[canalId];
    if (!sessao) return res.status(409).json({ success: false, error: "Canal n\u00e3o est\u00e1 carregado no momento." });
    if (sessao.tipo !== "webjs") {
      return res.status(422).json({ success: false, error: "A API oficial da Meta n\u00e3o permite apagar uma mensagem j\u00e1 enviada para todos." });
    }
    if (!sessao.client || sessao.status !== "conectado") {
      return res.status(409).json({ success: false, error: "O WhatsApp Web precisa estar conectado para apagar a mensagem." });
    }
    if (!registro.provider_message_id) {
      return res.status(422).json({ success: false, error: "Esta mensagem n\u00e3o possui o identificador necess\u00e1rio. Mensagens antigas n\u00e3o podem ser apagadas para todos." });
    }

    const mensagemWhatsapp = await sessao.client.getMessageById(registro.provider_message_id);
    if (!mensagemWhatsapp) return res.status(404).json({ success: false, error: "A mensagem n\u00e3o foi localizada no WhatsApp conectado." });

    await mensagemWhatsapp.delete(true);
    const { error: erroAtualizacao } = await supabase
      .from("mensagens")
      .update({ mensagem: "[Mensagem apagada]" })
      .eq("id", registro.id)
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId);
    if (erroAtualizacao) throw erroAtualizacao;

    return res.json({ success: true, mensagemId: registro.id });
  } catch (error) {
    console.error("[Apagar mensagem] Canal " + canalId + ":", error.message || error);
    return res.status(500).json({ success: false, error: "N\u00e3o foi poss\u00edvel apagar para todos. A mensagem pode estar fora do prazo permitido pelo WhatsApp." });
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
  return ctx;
};
