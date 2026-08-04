module.exports = function carregar_waba_client(ctx) {
  let {
    sessoes,
    path,
    app,
    supabase,
    validarCanalDoWorkspace
  } = ctx;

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


app.post("/waba/registrar", async (req, res) => {
  const { canalId, pin, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal.
  // Antes, atacante podia registrar/interferir em número WABA de outro cliente.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
    if (!canal) return res.status(404).json({ success: false, error: "Canal WABA não encontrado" });
    if (!canal.phone_number_id) return res.status(400).json({ success: false, error: "Phone Number ID faltando" });
    if (!canal.token_waba) return res.status(400).json({ success: false, error: "Token faltando" });
    const pinFinal = pin || "000000";
    console.log(`📞 [WABA] Canal ${canalId}: Registrando ${canal.phone_number_id}...`);
    const response = await fetch(`https://graph.facebook.com/v19.0/${canal.phone_number_id}/register`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${canal.token_waba}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", pin: pinFinal }),
    });
    const data = await response.json();
    if (data.error) { console.error(`❌ [WABA] Erro:`, data.error); return res.status(400).json({ success: false, error: data.error.message, codigo: data.error.code }); }
    if (data.success) {
      console.log(`✅ [WABA] Canal ${canalId}: registrado!`);
      try { await supabase.from("conexoes").update({ status: "conectado" }).eq("id", canalId); } catch (e) {}

      // 🆕 v4.4 — Auto-subscribe app no WABA pra receber webhooks.
      //    Antes era manual via curl. Sem isso, /register ativa o número mas mensagens
      //    recebidas NÃO disparam webhook (silêncio total — bug do canal 81/DISPARO 2).
      let subscribed = false;
      let subErro = null;
      if (canal.waba_id) {
        try {
          const webhookUrl = process.env.WABA_WEBHOOK_URL || "https://api.wolfgyn.com.br/webhook/meta";
          const subscriptionBody = canal.webhook_token
            ? {
                override_callback_uri: webhookUrl,
                verify_token: canal.webhook_token,
              }
            : {};

          const subResp = await fetch(`https://graph.facebook.com/v19.0/${canal.waba_id}/subscribed_apps`, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${canal.token_waba}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(subscriptionBody),
          });
          const subData = await subResp.json();
          if (subData.success) {
            subscribed = true;
            console.log(
              `📡 [WABA] Canal ${canalId}: app inscrito no webhook do WABA ${canal.waba_id}`
              + (canal.webhook_token ? ` | callback exclusivo: ${webhookUrl}` : " | sem token para callback exclusivo")
            );
          } else {
            subErro = subData.error?.message || JSON.stringify(subData);
            console.error(`⚠️ [WABA] Canal ${canalId}: subscribed_apps falhou:`, subErro);
          }
        } catch (e) {
          subErro = e.message;
          console.error(`⚠️ [WABA] Canal ${canalId}: subscribed_apps erro:`, e.message);
        }
      } else {
        subErro = "canal sem waba_id";
        console.error(`⚠️ [WABA] Canal ${canalId}: sem waba_id, não dá pra subscrever (mensagens não vão chegar)`);
      }

      return res.json({
        success: true,
        mensagem: subscribed
          ? "Número ativado e webhook subscrito! Pronto pra receber mensagens."
          : `Número ativado, mas webhook subscription falhou: ${subErro}. Pode subscrever manualmente depois.`,
        subscribed
      });
    }
    return res.json({ success: false, error: "Resposta inesperada", detalhes: data });
  } catch (error) { console.error("Erro /waba/registrar:", error.message); res.status(500).json({ success: false, error: error.message }); }
});

app.get("/waba/verificar-status", async (req, res) => {
  const { canalId, workspaceId } = req.query;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
    if (!canal) return res.json({ success: false, status: "desconectado" });
    if (!canal.phone_number_id || !canal.token_waba) {
      return res.json({
        success: false,
        status: "desconectado",
        error: "Canal WABA sem phone_number_id ou token_waba",
        numero: canal.numero || canal.nome || ""
      });
    }

    const graphVersion = process.env.META_GRAPH_VERSION || "v25.0";
    const authHeaders = { "Authorization": `Bearer ${canal.token_waba}` };
    const metaGet = async (path) => {
      const response = await fetch(`https://graph.facebook.com/${graphVersion}/${path}`, { headers: authHeaders });
      const body = await response.json();
      if (!response.ok || body.error) {
        const erro = new Error(body.error?.message || `Meta HTTP ${response.status}`);
        erro.meta = body.error || null;
        throw erro;
      }
      return body;
    };

    const traduzirErroConsultaMeta = (erro) => {
      const codigo = Number(erro?.meta?.code || 0);
      const texto = String(erro?.message || "").toLowerCase();
      if (codigo === 190 || (texto.includes("token") && texto.includes("expired"))) {
        return "O token da Meta expirou ou foi revogado. Gere um novo token permanente e atualize o canal.";
      }
      if (codigo === 10 || codigo === 200 || texto.includes("missing permissions")) {
        return "O token não possui permissão para consultar este número. Confirme as permissões whatsapp_business_management e whatsapp_business_messaging.";
      }
      if (codigo === 100 || texto.includes("unsupported get request") || texto.includes("object with id")) {
        return "A Meta não encontrou esse ID de número na conta informada. Confira o ID do número, o ID da conta WhatsApp Business e se o token pertence à mesma conta.";
      }
      return "Não foi possível consultar os dados do canal na Meta. Confira os identificadores e as permissões do token.";
    };

    let data = null;
    let phoneRealDaWaba = null;
    let erroConsultaDireta = null;
    try {
      data = await metaGet(`${canal.phone_number_id}?fields=status,display_phone_number,verified_name,quality_rating,name_status`);
    } catch (e) {
      erroConsultaDireta = e;
    }

    // Se o ID salvo estiver antigo ou o token não puder abrir o objeto diretamente,
    // localiza o número dentro da própria conta WABA. Se houver apenas um número,
    // também podemos corrigir automaticamente o phone_number_id salvo.
    if (!data && canal.waba_id) {
      try {
        const phonesData = await metaGet(`${canal.waba_id}/phone_numbers?fields=id,status,display_phone_number,verified_name,quality_rating,name_status&limit=100`);
        const numeros = Array.isArray(phonesData.data) ? phonesData.data : [];
        const numeroBanco = String(canal.numero || "").replace(/\D/g, "");
        phoneRealDaWaba = numeros.find(p => String(p.id) === String(canal.phone_number_id))
          || numeros.find(p => String(p.display_phone_number || "").replace(/\D/g, "") === numeroBanco)
          || (numeros.length === 1 ? numeros[0] : null);
        if (phoneRealDaWaba) {
          data = phoneRealDaWaba;
          if (String(phoneRealDaWaba.id) !== String(canal.phone_number_id)) {
            try {
              await supabase.from("conexoes").update({ phone_number_id: String(phoneRealDaWaba.id) })
                .eq("id", canalId)
                .eq("workspace_id", canal.workspace_id);
              canal.phone_number_id = String(phoneRealDaWaba.id);
            } catch (e) {}
          }
        }
      } catch (e) {
        if (!erroConsultaDireta) erroConsultaDireta = e;
      }
    }

    const consultaMetaOk = !!data;
    const erroMetaTraduzido = consultaMetaOk ? null : traduzirErroConsultaMeta(erroConsultaDireta);
    if (!data) {
      data = {
        status: canal.status === "conectado" ? "CONNECTED" : "UNKNOWN",
        display_phone_number: canal.numero || null,
        verified_name: canal.nome || null,
        quality_rating: null,
        name_status: null
      };
    }

    // O limite atual exibido no WhatsApp Manager vem deste campo. O campo antigo
    // messaging_limit_tier continua como fallback para contas ainda não migradas.
    let messagingLimitTier = null;
    let limiteFonte = null;
    const errosLimite = [];
    const aplicarLimiteMeta = (phone) => {
      if (!phone) return;
      data = { ...data, ...phone };
      if (phone.whatsapp_business_manager_messaging_limit) {
        messagingLimitTier = phone.whatsapp_business_manager_messaging_limit;
        limiteFonte = "meta.whatsapp_business_manager_messaging_limit";
      } else if (!messagingLimitTier && phone.messaging_limit_tier) {
        messagingLimitTier = phone.messaging_limit_tier;
        limiteFonte = "meta.messaging_limit_tier";
      }
    };

    aplicarLimiteMeta(phoneRealDaWaba);

    try {
      aplicarLimiteMeta(await metaGet(`${canal.phone_number_id}?fields=whatsapp_business_manager_messaging_limit,messaging_limit_tier`));
    } catch (e) {
      errosLimite.push(e.message);
      // Alguns ativos aceitam apenas um dos campos. As tentativas separadas evitam
      // perder o tier novo porque o campo legado não existe naquele número.
      for (const campo of ["whatsapp_business_manager_messaging_limit", "messaging_limit_tier"]) {
        try {
          aplicarLimiteMeta(await metaGet(`${canal.phone_number_id}?fields=${campo}`));
          if (messagingLimitTier) break;
        } catch (campoErro) {
          errosLimite.push(campoErro.message);
        }
      }
    }

    if (!messagingLimitTier && canal.waba_id) {
      try {
        const phonesData = await metaGet(`${canal.waba_id}/phone_numbers?fields=id,status,display_phone_number,verified_name,quality_rating,name_status,whatsapp_business_manager_messaging_limit,messaging_limit_tier&limit=100`);
        const phoneReal = Array.isArray(phonesData.data)
          ? phonesData.data.find(p => String(p.id) === String(canal.phone_number_id))
          : null;
        aplicarLimiteMeta(phoneReal);
      } catch (e) {
        errosLimite.push(e.message);
      }
    }

    if (!messagingLimitTier) {
      const tierBanco = canal.whatsapp_business_manager_messaging_limit || canal.messaging_limit_tier || canal.limite_tier || canal.limite_meta_tier || null;
      if (tierBanco) {
        messagingLimitTier = tierBanco;
        limiteFonte = "banco.conexoes";
      }
    }

    const resolverLimiteMeta = (valor) => {
      const texto = String(valor || "").toUpperCase();
      if (!texto) return null;
      if (texto.includes("UNLIMITED")) return Number.MAX_SAFE_INTEGER;
      const mil = texto.match(/(\d+(?:[.,]\d+)?)\s*K/);
      if (mil) return Math.round(Number(mil[1].replace(",", ".")) * 1000);
      const numero = texto.match(/(\d+)/);
      if (numero) return Number(numero[1]);
      return null;
    };

    const tierTexto = String(messagingLimitTier || "").toUpperCase();
    const limite24h =
      resolverLimiteMeta(messagingLimitTier) ||
      resolverLimiteMeta(canal.whatsapp_business_manager_messaging_limit) ||
      resolverLimiteMeta(canal.limite24h) ||
      resolverLimiteMeta(canal.limite_24h) ||
      resolverLimiteMeta(canal.limite_meta) ||
      resolverLimiteMeta(canal.limite_mensagens) ||
      resolverLimiteMeta(canal.messaging_limit) ||
      resolverLimiteMeta(canal.messaging_limit_tier) ||
      resolverLimiteMeta(tierTexto) ||
      null;

    let enviados24h = 0;
    let enviados1h = 0;
    let falhas24h = 0;
    let enviadosTotalCanal = 0;
    let metricasFonte = "supabase.mensagens";
    try {
      const desde24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const desde1h = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      const contarMensagens = async (desde, statusFalha = false) => {
        let query = supabase.from("mensagens")
          .select("id", { count: "exact", head: true })
          .eq("workspace_id", canal.workspace_id)
          .eq("canal_id", Number(canalId))
          .in("de", ["humano", "bot"])
          .gte("created_at", desde);
        if (statusFalha) query = query.in("status_entrega", ["failed", "falha", "erro"]);
        const { count, error } = await query;
        if (error) throw error;
        return count || 0;
      };

      [enviados24h, enviados1h, falhas24h] = await Promise.all([
        contarMensagens(desde24h),
        contarMensagens(desde1h),
        contarMensagens(desde24h, true)
      ]);
      enviadosTotalCanal = enviados24h;

      // Falhas rejeitadas antes de a Meta devolver wamid não entram em mensagens.
      // Somamos somente essas, para não duplicar as falhas recebidas por webhook.
      const desde24hMs = new Date(desde24h).getTime();
      const desdeBusca = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const { data: disparosCanal } = await supabase.from("disparos")
        .select("id")
        .eq("workspace_id", canal.workspace_id)
        .eq("canal_id", Number(canalId))
        .eq("tipo", "waba")
        .gte("created_at", desdeBusca)
        .order("created_at", { ascending: false })
        .limit(2000);
      const ids = (disparosCanal || []).map(d => d.id).filter(Boolean);
      if (ids.length > 0) {
        const { data: contatosCanal } = await supabase.from("disparo_contatos")
          .select("status,created_at,updated_at,provider_message_id")
          .in("disparo_id", ids)
          .eq("status", "falha")
          .is("provider_message_id", null);
        for (const c of (contatosCanal || [])) {
          const valorData = c.updated_at || c.created_at;
          const ms = valorData ? new Date(valorData).getTime() : 0;
          if (!Number.isFinite(ms) || ms <= 0) continue;
          if (ms >= desde24hMs) falhas24h++;
        }
      }
    } catch (e) {
      metricasFonte = "indisponivel";
      console.warn(`[WABA Status] Falha ao contar disparos do canal ${canalId}:`, e.message);
    }

    const conectado = consultaMetaOk
      ? (data.status === "CONNECTED" || data.status === "REGISTERED" || !data.status)
      : canal.status === "conectado";
    const statusBanco = conectado ? "conectado" : "desconectado";
    try { await supabase.from("conexoes").update({ status: statusBanco, numero: data.display_phone_number || canal.nome || canal.phone_number_id }).eq("id", canalId); } catch (e) {}
    res.json({
      success: consultaMetaOk,
      status: statusBanco,
      error: erroMetaTraduzido,
      error_code: erroConsultaDireta?.meta?.code || null,
      error_subcode: erroConsultaDireta?.meta?.error_subcode || null,
      meta_status: data.status,
      numero: data.display_phone_number,
      nome: data.verified_name,
      name_status: data.name_status || null,
      quality_rating: data.quality_rating || null,
      messaging_limit_tier: messagingLimitTier,
      whatsapp_business_manager_messaging_limit: data.whatsapp_business_manager_messaging_limit || messagingLimitTier,
      limite24h,
      limite_fonte: limiteFonte,
      limite_erros: limiteFonte ? [] : ["A Meta não disponibilizou o limite para este token ou número."],
      limite1h: null,
      enviados24h,
      enviados1h,
      falhas24h,
      enviadosTotalCanal,
      metricas_fonte: metricasFonte,
      metricas_descricao: "Mensagens de saida aceitas e falhas registradas neste canal nas ultimas 24 horas"
    });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/waba/testar", async (req, res) => {
  const { phoneNumberId, wabaId, token } = req.body;
  // 🔒 NÃO precisa validação multi-tenant — esse endpoint só testa credenciais
  // que o usuário ainda nem salvou. Não acessa banco com IDs de outros workspaces.
  if (!phoneNumberId || !token) return res.status(400).json({ success: false, error: "Informe o ID do número e o token permanente." });
  try {
    const graphVersion = process.env.META_GRAPH_VERSION || "v25.0";
    const consultar = async (path) => {
      const response = await fetch(`https://graph.facebook.com/${graphVersion}/${path}`, { headers: { "Authorization": `Bearer ${token}` } });
      const body = await response.json();
      if (!response.ok || body.error) {
        const erro = new Error(body.error?.message || `Meta HTTP ${response.status}`);
        erro.meta = body.error || null;
        throw erro;
      }
      return body;
    };
    const traduzir = (erro) => {
      const codigo = Number(erro?.meta?.code || 0);
      const texto = String(erro?.message || "").toLowerCase();
      if (codigo === 190) return "Token da Meta expirado ou inválido. Gere um novo token permanente.";
      if (codigo === 10 || codigo === 200 || texto.includes("missing permissions")) return "O token não possui as permissões necessárias para consultar esse número.";
      if (codigo === 100 || texto.includes("unsupported get request") || texto.includes("object with id")) return "A Meta não encontrou esse ID de número. Confira se o ID, a conta WhatsApp Business e o token pertencem à mesma conta.";
      return "Não foi possível consultar o canal na Meta. Confira os dados informados.";
    };
    const resolverLimite = (valor) => {
      const texto = String(valor || "").toUpperCase();
      if (!texto) return null;
      if (texto.includes("UNLIMITED")) return Number.MAX_SAFE_INTEGER;
      const mil = texto.match(/(\d+(?:[.,]\d+)?)\s*K/);
      if (mil) return Math.round(Number(mil[1].replace(",", ".")) * 1000);
      const numero = texto.match(/(\d+)/);
      return numero ? Number(numero[1]) : null;
    };

    let data = null;
    let erroConsulta = null;
    try {
      data = await consultar(`${phoneNumberId}?fields=id,status,display_phone_number,verified_name,quality_rating,name_status`);
    } catch (e) {
      erroConsulta = e;
    }
    if (!data && wabaId) {
      try {
        const lista = await consultar(`${wabaId}/phone_numbers?fields=id,status,display_phone_number,verified_name,quality_rating,name_status&limit=100`);
        const numeros = Array.isArray(lista.data) ? lista.data : [];
        data = numeros.find(p => String(p.id) === String(phoneNumberId)) || (numeros.length === 1 ? numeros[0] : null);
      } catch (e) {
        if (!erroConsulta) erroConsulta = e;
      }
    }
    if (!data) return res.json({ success: false, error: traduzir(erroConsulta), error_code: erroConsulta?.meta?.code || null });

    let tier = null;
    for (const campo of ["whatsapp_business_manager_messaging_limit", "messaging_limit_tier"]) {
      try {
        const limiteData = await consultar(`${data.id || phoneNumberId}?fields=${campo}`);
        tier = limiteData[campo] || tier;
        if (tier) break;
      } catch (e) {}
    }

    res.json({
      success: true,
      status: data.status || "CONECTADO",
      nome: data.display_phone_number || data.verified_name || "Número localizado",
      numero: data.display_phone_number || null,
      verified_name: data.verified_name || null,
      quality_rating: data.quality_rating || null,
      name_status: data.name_status || null,
      phone_number_id: data.id || phoneNumberId,
      whatsapp_business_manager_messaging_limit: tier,
      messaging_limit_tier: tier,
      limite24h: resolverLimite(tier)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Não foi possível testar a conexão com a Meta." });
  }
});

// ═════════════════════════════════════════════════════════════════════
// 🚀 WORKER DE DISPAROS EM MASSA — WebJS
// ═════════════════════════════════════════════════════════════════════


async function metaTemplateAPI(metodo, wabaId, token, endpoint, body = null) {
  const graphVersion = process.env.META_GRAPH_VERSION || "v25.0";
  const url = `https://graph.facebook.com/${graphVersion}/${wabaId}${endpoint}`;
  const opts = {
    method: metodo,
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" }
  };
  if (body) opts.body = JSON.stringify(body);
  const resp = await fetch(url, opts);
  const data = await resp.json();
  if (data.error) throw new Error(`Meta: ${data.error.message} (code ${data.error.code})`);
  return data;
}

function mapearStatusMeta(statusMeta) {
  const m = {
    "APPROVED": "aprovado", "PENDING": "pendente", "REJECTED": "rejeitado",
    "PAUSED": "pausado", "DISABLED": "desativado", "IN_APPEAL": "em_recurso",
    "PENDING_DELETION": "deletando", "DELETED": "deletado"
  };
  return m[statusMeta] || "pendente";
}

function normalizarMotivoRejeicaoMeta(valor) {
  const texto = String(valor || "").trim();
  if (!texto || ["NONE", "NULL", "N/A"].includes(texto.toUpperCase())) return null;
  return texto;
}

  Object.assign(ctx, {
    criarSessaoWaba,
    metaTemplateAPI,
    mapearStatusMeta,
    normalizarMotivoRejeicaoMeta
  });
  return ctx;
};
