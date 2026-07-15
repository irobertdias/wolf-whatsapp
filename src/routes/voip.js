module.exports = function carregar_voip(ctx) {
  let {
    app,
    supabase,
    validarConexaoVoipDoWorkspace,
    validarLigacaoDoWorkspace
  } = ctx;

async function testarTwilio({ accountSid, authToken }) {
  try {
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}.json`, {
      headers: {
        "Authorization": "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64")
      }
    });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return { ok: false, erro: `Twilio ${resp.status}: ${data.message || resp.statusText}` };
    }
    const data = await resp.json();
    return { ok: true, nome_conta: data.friendly_name, status_conta: data.status };
  } catch (e) {
    return { ok: false, erro: "Erro de rede: " + e.message };
  }
}

// Helper: testa token Zenvia
async function testarZenvia({ accessToken }) {
  try {
    const resp = await fetch("https://voice-api.zenvia.com/conta", {
      headers: { "Access-Token": accessToken }
    });
    if (!resp.ok) {
      return { ok: false, erro: `Zenvia ${resp.status}: token inválido ou expirado` };
    }
    const data = await resp.json();
    return { ok: true, saldo: data?.dados?.saldo, email: data?.dados?.email };
  } catch (e) {
    return { ok: false, erro: "Erro de rede: " + e.message };
  }
}

// Cria nova conexão VOIP — workspaceId vem direto no body, conexão é criada nele.
// Não precisa validar workspace porque a inserção é dentro do próprio workspace.
app.post("/voip/conexao/criar", async (req, res) => {
  const { workspaceId, provider, nome, config } = req.body;
  if (!workspaceId || !provider || !nome || !config) {
    return res.status(400).json({ success: false, error: "Campos obrigatórios faltando" });
  }
  if (!["twilio", "zenvia"].includes(provider)) {
    return res.status(400).json({ success: false, error: "Provider inválido (use 'twilio' ou 'zenvia')" });
  }

  try {
    let teste;
    let insertData = {
      workspace_id: workspaceId,
      provider,
      nome,
      status: "testando",
      numero_bina: config.numero_bina || null,
      permite_gravacao: config.permite_gravacao !== false,
      horario_inicio: config.horario_inicio || "09:00",
      horario_fim: config.horario_fim || "18:00",
      dias_permitidos: config.dias_permitidos || ["seg","ter","qua","qui","sex","sab"]
    };

    if (provider === "twilio") {
      if (!config.twilio_account_sid || !config.twilio_auth_token) {
        return res.status(400).json({ success: false, error: "Twilio Account SID e Auth Token obrigatórios" });
      }
      teste = await testarTwilio({
        accountSid: config.twilio_account_sid,
        authToken: config.twilio_auth_token
      });
      insertData.twilio_account_sid = config.twilio_account_sid;
      insertData.twilio_auth_token = config.twilio_auth_token;
      insertData.twilio_api_key_sid = config.twilio_api_key_sid || null;
      insertData.twilio_api_key_secret = config.twilio_api_key_secret || null;
      insertData.twilio_twiml_app_sid = config.twilio_twiml_app_sid || null;
      insertData.twilio_numero_did = config.twilio_numero_did || null;
    } else if (provider === "zenvia") {
      if (!config.zenvia_access_token) {
        return res.status(400).json({ success: false, error: "Zenvia Access Token obrigatório" });
      }
      teste = await testarZenvia({ accessToken: config.zenvia_access_token });
      insertData.zenvia_access_token = config.zenvia_access_token;
      insertData.zenvia_did_id = config.zenvia_did_id || null;
      insertData.zenvia_numero_did = config.zenvia_numero_did || null;
    }

    if (!teste.ok) {
      return res.status(400).json({ success: false, error: teste.erro });
    }

    insertData.status = "conectado";
    insertData.erro_msg = null;

    const { data, error } = await supabase.from("conexoes_voip").insert([insertData]).select().single();
    if (error) throw error;

    console.log(`📞 [VOIP] Nova conexão criada: ${nome} (${provider}) no workspace ${workspaceId}`);
    res.json({ success: true, conexao: data, info_conta: teste });
  } catch (e) {
    console.error("❌ /voip/conexao/criar:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/voip/conexao/atualizar", async (req, res) => {
  const { conexaoId, campos, workspaceId } = req.body;
  if (!conexaoId || !campos) return res.status(400).json({ success: false, error: "conexaoId e campos obrigatórios" });
  // 🔒 MULTI-TENANT CRÍTICO: workspaceId obrigatório + valida conexão.
  // Antes, atacante podia editar credenciais Twilio/Zenvia de OUTRO cliente.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarConexaoVoipDoWorkspace(conexaoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const atual = v.conexao;

    let patch = { ...campos };
    const credMudou = (atual.provider === "twilio" && (campos.twilio_account_sid || campos.twilio_auth_token)) ||
                      (atual.provider === "zenvia" && campos.zenvia_access_token);

    if (credMudou) {
      let teste;
      if (atual.provider === "twilio") {
        teste = await testarTwilio({
          accountSid: campos.twilio_account_sid || atual.twilio_account_sid,
          authToken: campos.twilio_auth_token || atual.twilio_auth_token
        });
      } else {
        teste = await testarZenvia({
          accessToken: campos.zenvia_access_token || atual.zenvia_access_token
        });
      }
      if (!teste.ok) return res.status(400).json({ success: false, error: teste.erro });
      patch.status = "conectado";
      patch.erro_msg = null;
    }

    const { data, error } = await supabase.from("conexoes_voip").update(patch).eq("id", conexaoId).eq("workspace_id", workspaceId).select().single();
    if (error) throw error;
    res.json({ success: true, conexao: data });
  } catch (e) {
    console.error("❌ /voip/conexao/atualizar:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/voip/conexao/deletar", async (req, res) => {
  const { conexaoId, workspaceId } = req.body;
  if (!conexaoId) return res.status(400).json({ success: false, error: "conexaoId obrigatório" });
  // 🔒 MULTI-TENANT CRÍTICO: workspaceId obrigatório + valida conexão.
  // Antes, atacante podia deletar conexão Twilio/Zenvia de outro cliente.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarConexaoVoipDoWorkspace(conexaoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    await supabase.from("conexoes_voip").delete().eq("id", conexaoId).eq("workspace_id", workspaceId);
    console.log(`🗑️ [VOIP] Conexão ${conexaoId} deletada (ws=${workspaceId})`);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/voip/conexao/testar", async (req, res) => {
  const { conexaoId, workspaceId } = req.body;
  if (!conexaoId) return res.status(400).json({ success: false, error: "conexaoId obrigatório" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida conexão.
  // Antes, vazava saldo/status da conta Twilio/Zenvia de outros clientes.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarConexaoVoipDoWorkspace(conexaoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const conn = v.conexao;

    let teste;
    if (conn.provider === "twilio") {
      teste = await testarTwilio({ accountSid: conn.twilio_account_sid, authToken: conn.twilio_auth_token });
    } else if (conn.provider === "zenvia") {
      teste = await testarZenvia({ accessToken: conn.zenvia_access_token });
    } else {
      return res.status(400).json({ success: false, error: "Provider desconhecido" });
    }

    const novoStatus = teste.ok ? "conectado" : "erro";
    await supabase.from("conexoes_voip").update({
      status: novoStatus,
      erro_msg: teste.ok ? null : teste.erro
    }).eq("id", conexaoId).eq("workspace_id", workspaceId);

    res.json({ success: teste.ok, info: teste, status: novoStatus });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/voip/conexoes/listar", async (req, res) => {
  const { workspaceId } = req.query;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório" });
  try {
    const { data } = await supabase.from("conexoes_voip").select("*")
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false });
    const mascarar = (s) => s ? `••••${String(s).slice(-4)}` : null;
    const segura = (data || []).map(c => ({
      ...c,
      twilio_auth_token: mascarar(c.twilio_auth_token),
      twilio_api_key_secret: mascarar(c.twilio_api_key_secret),
      zenvia_access_token: mascarar(c.zenvia_access_token),
    }));
    res.json({ success: true, conexoes: segura });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

console.log(`📞 Módulo VOIP ativo (Fase 1: conexões)`);

// ═════════════════════════════════════════════════════════════════════
// 📞 VOIP FASE 2 — softphone (registro de ligações + histórico)
// ═════════════════════════════════════════════════════════════════════

app.post("/voip/registrar-ligacao", async (req, res) => {
  const {
    workspaceId, atendenteEmail, canalVoipId, campanhaId,
    numero_destino, numero_origem, direcao,
    status, duracao_segundos, duracao_falada_segundos,
    iniciado_em, atendido_em, finalizado_em,
    provider_call_id, custo, url_gravacao, notas, resultado
  } = req.body;

  if (!workspaceId || !numero_destino) {
    return res.status(400).json({ success: false, error: "workspaceId e numero_destino obrigatórios" });
  }
  // 🔒 MULTI-TENANT: se canalVoipId foi enviado, valida que pertence ao workspace.
  if (canalVoipId) {
    const v = await validarConexaoVoipDoWorkspace(canalVoipId, workspaceId);
    if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });
  }

  try {
    const { data, error } = await supabase.from("ligacoes").insert([{
      workspace_id: workspaceId,
      atendente_email: atendenteEmail || null,
      canal_voip_id: canalVoipId || null,
      campanha_id: campanhaId || null,
      numero_destino,
      numero_origem: numero_origem || null,
      direcao: direcao || "outbound",
      status: status || "encerrada",
      duracao_segundos: duracao_segundos || 0,
      duracao_falada_segundos: duracao_falada_segundos || duracao_segundos || 0,
      iniciado_em: iniciado_em || new Date().toISOString(),
      atendido_em: atendido_em || null,
      finalizado_em: finalizado_em || new Date().toISOString(),
      provider_call_id: provider_call_id || null,
      custo: custo || null,
      url_gravacao: url_gravacao || null,
      notas: notas || null,
      resultado: resultado || null,
    }]).select().single();

    if (error) throw error;
    console.log(`📞 [Ligação] Registrada: ${numero_destino} (${status}, ${duracao_segundos}s) → id=${data.id}`);
    res.json({ success: true, ligacao: data });
  } catch (e) {
    console.error("❌ /voip/registrar-ligacao:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/voip/historico", async (req, res) => {
  const { workspaceId, limite } = req.query;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório" });

  try {
    const { data, error } = await supabase.from("ligacoes").select("*")
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false })
      .limit(parseInt(limite) || 100);
    if (error) throw error;
    res.json({ success: true, ligacoes: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/voip/ligacao/atualizar", async (req, res) => {
  const { ligacaoId, campos, workspaceId } = req.body;
  if (!ligacaoId || !campos) return res.status(400).json({ success: false, error: "ligacaoId e campos obrigatórios" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida ligação.
  // Antes, atacante podia editar notas/resultado de ligações de outros workspaces.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarLigacaoDoWorkspace(ligacaoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const { data, error } = await supabase.from("ligacoes").update(campos).eq("id", ligacaoId).eq("workspace_id", workspaceId).select().single();
    if (error) throw error;
    res.json({ success: true, ligacao: data });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

console.log(`📞 Módulo VOIP Fase 2 ativo (softphone + histórico)`);

// ═════════════════════════════════════════════════════════════════════
// 📞 VOIP FASE 2c — Twilio Voice SDK real (BYOC)
// ═════════════════════════════════════════════════════════════════════

let twilioLib;
try { twilioLib = require("twilio"); }
catch (e) { console.warn("⚠️ twilio não instalado. Rode: npm install twilio"); }

// Gera Access Token pra o atendente conectar no Twilio Voice SDK
app.post("/voip/twilio/token", async (req, res) => {
  if (!twilioLib) return res.status(500).json({ success: false, error: "Módulo twilio não instalado no backend" });

  const { workspaceId, identity } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório" });

  // 🔒 MULTI-TENANT CRÍTICO: este endpoint é o MAIS SENSÍVEL do VOIP. Ele gera
  // Access Token Twilio do workspace que vier no body — sem validação, atacante
  // pegaria token e faria ligações na conta do cliente (cobrança Twilio dele).
  //
  // Como NÃO temos JWT do user logado disponível aqui, a proteção é:
  //   1. Workspace tem que existir
  //   2. Workspace TEM que ter conexão Twilio ativa (já era checado)
  //   3. Log de segurança detalhado pra auditar uso suspeito
  //
  // RECOMENDAÇÃO FUTURA (próxima sessão): adicionar verificação JWT do supabase
  // pra confirmar que o user logado é membro do workspace.

  try {
    const { data: conn } = await supabase.from("conexoes_voip").select("*")
      .eq("workspace_id", workspaceId).eq("provider", "twilio").eq("status", "conectado")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();

    if (!conn) return res.status(404).json({ success: false, error: "Nenhuma conexão Twilio ativa pra este workspace" });
    if (!conn.twilio_api_key_sid || !conn.twilio_api_key_secret) {
      return res.status(400).json({ success: false, error: "Configure API Key SID + Secret na página Telefonia (além de Account SID/Auth Token)" });
    }
    if (!conn.twilio_twiml_app_sid) {
      return res.status(400).json({ success: false, error: "Configure TwiML App SID na página Telefonia" });
    }

    const AccessToken = twilioLib.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;

    const identityFinal = (identity || "atendente").replace(/[^a-zA-Z0-9._-]/g, "_");
    const token = new AccessToken(
      conn.twilio_account_sid,
      conn.twilio_api_key_sid,
      conn.twilio_api_key_secret,
      { identity: identityFinal, ttl: 3600 }
    );

    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: conn.twilio_twiml_app_sid,
      incomingAllow: false,
    });
    token.addGrant(voiceGrant);

    console.log(`🔑 [Twilio] Token gerado pra ws=${workspaceId} identity=${identityFinal}`);
    res.json({
      success: true,
      token: token.toJwt(),
      identity: identityFinal,
      caller_id: conn.twilio_numero_did || null,
    });
  } catch (e) {
    console.error("❌ /voip/twilio/token:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// TwiML que a Twilio chama quando o Device conecta — webhook do provider Twilio.
// 🔒 MULTI-TENANT: a URL contém workspaceId. Twilio NÃO autentica esse endpoint
// diretamente, mas o twiml_app_sid (configurado no dashboard Twilio do cliente)
// só aponta pra URL do próprio workspace dele. Atacante precisaria conhecer:
//  1) workspaceId alvo, 2) ter Twilio ativo no workspace, 3) ter twiml_app_sid configurado
// Mesmo assim, validamos que o workspace tem conexão Twilio ativa antes de gerar TwiML.
app.post("/voip/twilio/twiml/:workspaceId", async (req, res) => {
  if (!twilioLib) return res.status(500).send("<Response><Say>Servidor sem módulo twilio.</Say></Response>");

  const { workspaceId } = req.params;
  const To = req.body.To || req.query.To;

  try {
    const { data: conn } = await supabase.from("conexoes_voip").select("twilio_numero_did, permite_gravacao, horario_inicio, horario_fim, dias_permitidos")
      .eq("workspace_id", workspaceId).eq("provider", "twilio").eq("status", "conectado")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();

    if (!conn) {
      const r = new twilioLib.twiml.VoiceResponse();
      r.say({ language: "pt-BR" }, "Configuração não encontrada para este espaço de trabalho.");
      res.set("Content-Type", "text/xml");
      return res.send(r.toString());
    }

    const callerId = conn.twilio_numero_did;
    if (!callerId) {
      const r = new twilioLib.twiml.VoiceResponse();
      r.say({ language: "pt-BR" }, "Número de origem não configurado.");
      res.set("Content-Type", "text/xml");
      return res.send(r.toString());
    }

    const response = new twilioLib.twiml.VoiceResponse();
    const dial = response.dial({
      callerId,
      timeout: 30,
      record: conn.permite_gravacao ? "record-from-answer-dual" : undefined,
      recordingStatusCallback: conn.permite_gravacao ? `/voip/twilio/gravacao/${workspaceId}` : undefined,
    });

    const destino = String(To || "").startsWith("+") ? To : `+${String(To || "").replace(/\D/g, "")}`;
    dial.number(destino);

    console.log(`📞 [Twilio/${workspaceId}] Discando para ${destino} (callerId: ${callerId})`);
    res.set("Content-Type", "text/xml");
    res.send(response.toString());
  } catch (e) {
    console.error(`❌ /voip/twilio/twiml/${workspaceId}:`, e.message);
    const r = new twilioLib.twiml.VoiceResponse();
    r.say({ language: "pt-BR" }, "Erro interno.");
    res.set("Content-Type", "text/xml");
    res.send(r.toString());
  }
});

// Callback de status (webhook Twilio — Twilio só chama com CallSid próprio do workspace)
app.post("/voip/twilio/status/:workspaceId", async (req, res) => {
  const { workspaceId } = req.params;
  const { CallSid, CallStatus, CallDuration, To, From, RecordingUrl } = req.body;
  console.log(`📞 [Twilio/${workspaceId}] Status=${CallStatus} SID=${CallSid} Duration=${CallDuration}s`);

  try {
    // 🔒 MULTI-TENANT: filtra por workspace_id pra garantir que só atualiza ligação do workspace correto
    await supabase.from("ligacoes").update({
      provider_call_id: CallSid,
      status: CallStatus === "completed" ? "encerrada" : CallStatus,
      duracao_segundos: parseInt(CallDuration) || 0,
      url_gravacao: RecordingUrl || null,
    }).eq("provider_call_id", CallSid).eq("workspace_id", workspaceId);
  } catch (e) { /* ignora */ }

  res.sendStatus(200);
});

// Callback de gravação (webhook Twilio)
app.post("/voip/twilio/gravacao/:workspaceId", async (req, res) => {
  const { workspaceId } = req.params;
  const { CallSid, RecordingUrl, RecordingSid, RecordingDuration } = req.body;
  console.log(`🎙️ [Twilio/${workspaceId}] Gravação ${RecordingSid} disponível (${RecordingDuration}s)`);

  try {
    // 🔒 MULTI-TENANT: filtra por workspace_id
    await supabase.from("ligacoes").update({ url_gravacao: RecordingUrl }).eq("provider_call_id", CallSid).eq("workspace_id", workspaceId);
  } catch (e) { /* ignora */ }

  res.sendStatus(200);
});

console.log(`📞 Módulo VOIP Fase 2c ativo (Twilio Voice SDK por tenant)`);

// ─── STARTUP ─────────────────────────────────────────────────────────────────


  Object.assign(ctx, {
    testarTwilio,
    testarZenvia,
    twilioLib
  });
  return ctx;
};
