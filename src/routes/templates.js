module.exports = function carregar_templates(ctx) {
  let {
    app,
    supabase,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace
  } = ctx;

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

app.post("/templates/criar", async (req, res) => {
  const { workspaceId, canalId, nomeAmigavel, metaTemplateName, categoria, idioma, componentes, criadoPor } = req.body;
  if (!workspaceId || !canalId || !metaTemplateName || !componentes) {
    return res.status(400).json({ success: false, error: "Campos obrigatórios faltando" });
  }
  // 🔒 MULTI-TENANT CRÍTICO: valida canal pertence ao workspace.
  // Antes, atacante podia criar template no WABA de OUTRO cliente (Meta cobra dele).
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
    if (!canal) return res.status(404).json({ success: false, error: "Canal WABA não encontrado" });
    if (!canal.waba_id || !canal.token_waba) return res.status(400).json({ success: false, error: "Canal sem waba_id ou token" });

    const respMeta = await metaTemplateAPI("POST", canal.waba_id, canal.token_waba, "/message_templates", {
      name: metaTemplateName.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      category: categoria || "MARKETING",
      language: idioma || "pt_BR",
      components: componentes
    });

    const { data: inserted, error: errIns } = await supabase.from("templates_waba").insert([{
      workspace_id: workspaceId,
      canal_id: canalId,
      waba_id: canal.waba_id,
      meta_template_id: respMeta.id,
      meta_template_name: metaTemplateName.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      nome_amigavel: nomeAmigavel || metaTemplateName,
      categoria: categoria || "MARKETING",
      idioma: idioma || "pt_BR",
      status: mapearStatusMeta(respMeta.status || "PENDING"),
      componentes,
      criado_por: criadoPor || "sistema",
      enviado_meta_em: new Date().toISOString(),
      ultima_sincronizacao: new Date().toISOString()
    }]).select().single();

    if (errIns) throw errIns;
    console.log(`📨 [Template ${inserted.id}] Enviado pra Meta: ${metaTemplateName}`);
    res.json({ success: true, template: inserted });
  } catch (e) {
    console.error("Erro /templates/criar:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/templates/deletar", async (req, res) => {
  const { templateId, workspaceId } = req.body;
  if (!templateId) return res.status(400).json({ success: false, error: "templateId obrigatório" });
  // 🔒 MULTI-TENANT CRÍTICO: workspaceId obrigatório + valida template.
  // Antes, atacante podia deletar template alheio do banco E da Meta!
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarTemplateDoWorkspace(templateId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const { data: tpl } = await supabase.from("templates_waba").select("*").eq("id", templateId).single();
    if (!tpl) return res.status(404).json({ success: false, error: "Template não encontrado" });

    const { data: canal } = await supabase.from("conexoes").select("token_waba").eq("id", tpl.canal_id).single();

    if (canal?.token_waba && tpl.meta_template_name) {
      try {
        await metaTemplateAPI("DELETE", tpl.waba_id, canal.token_waba, `/message_templates?name=${encodeURIComponent(tpl.meta_template_name)}`);
      } catch (e) {
        console.log(`⚠️ Erro ao deletar na Meta (ignorado): ${e.message}`);
      }
    }

    await supabase.from("templates_waba").delete().eq("id", templateId).eq("workspace_id", workspaceId);
    console.log(`🗑️ [Template ${templateId}] Deletado (ws=${workspaceId})`);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/templates/sincronizar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório" });
  // 🔒 MULTI-TENANT: valida canal pertence ao workspace.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const result = await sincronizarCanalTemplates(canalId);
    if (!result.ok) return res.status(500).json({ success: false, error: result.motivo });
    // 🆕 v4.4 — retorna count detalhado pro frontend mostrar quantos foram importados/atualizados
    res.json({
      success: true,
      count: result.count,
      importados: result.importados,
      atualizados: result.atualizados,
      mantidos: result.mantidos
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Consulta o template selecionado diretamente na Meta e devolve o registro ja
// atualizado. Categoria e status da tela nunca dependem do valor original.
app.get("/templates/verificar-status", async (req, res) => {
  const { templateId, workspaceId } = req.query;
  if (!templateId || !workspaceId) {
    return res.status(400).json({ success: false, error: "templateId e workspaceId obrigatorios" });
  }

  const validacao = await validarTemplateDoWorkspace(templateId, workspaceId);
  if (!validacao.ok) return res.status(403).json({ success: false, error: validacao.motivo });

  try {
    const { data: template } = await supabase.from("templates_waba").select("*").eq("id", templateId).single();
    if (!template) return res.status(404).json({ success: false, error: "Template nao encontrado" });

    const { data: canal } = await supabase.from("conexoes").select("*")
      .eq("id", template.canal_id)
      .eq("workspace_id", workspaceId)
      .eq("tipo", "waba")
      .single();
    if (!canal?.waba_id || !canal?.token_waba) {
      return res.status(400).json({ success: false, error: "Canal WABA sem waba_id ou token_waba" });
    }

    const nome = encodeURIComponent(template.meta_template_name || "");
    const resposta = await metaTemplateAPI(
      "GET",
      canal.waba_id,
      canal.token_waba,
      `/message_templates?fields=id,name,status,category,correct_category,language,rejected_reason,components&name=${nome}&limit=100`
    );
    const templateMeta = (resposta.data || []).find(meta =>
      String(meta.id) === String(template.meta_template_id) ||
      (meta.name === template.meta_template_name && (!template.idioma || meta.language === template.idioma))
    );
    if (!templateMeta) {
      return res.status(404).json({ success: false, error: "Template nao encontrado na Meta" });
    }

    const agora = new Date().toISOString();
    const patch = {
      meta_template_id: templateMeta.id,
      meta_template_name: templateMeta.name,
      status: mapearStatusMeta(templateMeta.status),
      categoria: templateMeta.category || template.categoria,
      idioma: templateMeta.language || template.idioma,
      componentes: templateMeta.components || template.componentes || [],
      motivo_rejeicao: normalizarMotivoRejeicaoMeta(templateMeta.rejected_reason),
      ultima_sincronizacao: agora,
      updated_at: agora
    };
    if (patch.status === "aprovado" && !template.aprovado_em) patch.aprovado_em = agora;

    const { data: atualizado, error: erroUpdate } = await supabase.from("templates_waba")
      .update(patch)
      .eq("id", template.id)
      .eq("workspace_id", workspaceId)
      .select()
      .single();
    if (erroUpdate) throw erroUpdate;

    res.json({
      success: true,
      fonte: "meta.message_templates",
      template: {
        ...atualizado,
        correct_category: templateMeta.correct_category || null,
        categoria_meta: templateMeta.category || null
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

async function sincronizarCanalTemplates(canalId) {
  const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
  if (!canal || !canal.waba_id || !canal.token_waba) return { ok: false, motivo: "canal sem waba_id ou token_waba" };

  // 🆕 v4.4 — Sync agora IMPORTA templates novos da Meta também (antes só atualizava
  //    status de pendentes que já existiam no banco — por isso templates criados direto
  //    no painel da Meta nunca apareciam no Wolf System).

  console.log(`🔄 [WABA ${canal.waba_id}] Buscando templates na Meta...`);

  let importados = 0, atualizados = 0, mantidos = 0;

  try {
    // Inclui 'components' pra importar templates novos com corpo completo
    const respMeta = await metaTemplateAPI("GET", canal.waba_id, canal.token_waba, "/message_templates?fields=id,name,status,category,correct_category,language,rejected_reason,components&limit=200");
    const templatesMeta = respMeta.data || [];

    // Busca todos templates DESTE canal no banco pra fazer match
    const { data: existentes } = await supabase.from("templates_waba")
      .select("*").eq("canal_id", canalId);
    const existentesMap = new Map();
    (existentes || []).forEach(t => {
      if (t.meta_template_id) existentesMap.set(`id:${t.meta_template_id}`, t);
      // Fallback: nome+idioma (templates antigos podem não ter meta_template_id)
      existentesMap.set(`nome:${t.meta_template_name}|${t.idioma}`, t);
    });

    for (const meta of templatesMeta) {
      const existente = existentesMap.get(`id:${meta.id}`) || existentesMap.get(`nome:${meta.name}|${meta.language}`);
      const novoStatus = mapearStatusMeta(meta.status);

      if (!existente) {
        // 🆕 Template existe na Meta mas não no banco → IMPORTA
        const { error: errIns } = await supabase.from("templates_waba").insert([{
          workspace_id: canal.workspace_id,
          canal_id: canalId,
          waba_id: canal.waba_id,
          meta_template_id: meta.id,
          meta_template_name: meta.name,
          nome_amigavel: meta.name,
          categoria: meta.category || "MARKETING",
          idioma: meta.language || "pt_BR",
          status: novoStatus,
          componentes: meta.components || [],
          motivo_rejeicao: normalizarMotivoRejeicaoMeta(meta.rejected_reason),
          criado_por: "sincronizacao_meta",
          enviado_meta_em: new Date().toISOString(),
          ultima_sincronizacao: new Date().toISOString(),
          aprovado_em: novoStatus === "aprovado" ? new Date().toISOString() : null
        }]);
        if (errIns) {
          console.error(`⚠️ [Sync] Erro importando "${meta.name}":`, errIns.message);
          continue;
        }
        importados++;
        console.log(`📥 [Sync] Importado: ${meta.name} (${novoStatus})`);
      } else {
        // A Meta pode recategorizar UTILITY para MARKETING sem mudar APPROVED.
        // Por isso todos os campos controlados pela Meta são atualizados sempre.
        const statusMudou = novoStatus !== existente.status;
        const categoriaMeta = meta.category || existente.categoria;
        const idiomaMeta = meta.language || existente.idioma;
        const componentesMeta = meta.components || existente.componentes || [];
        const motivoMeta = normalizarMotivoRejeicaoMeta(meta.rejected_reason);
        const dadosMudaram =
          statusMudou ||
          categoriaMeta !== existente.categoria ||
          idiomaMeta !== existente.idioma ||
          String(meta.id) !== String(existente.meta_template_id || "") ||
          meta.name !== existente.meta_template_name ||
          JSON.stringify(componentesMeta) !== JSON.stringify(existente.componentes || []) ||
          motivoMeta !== normalizarMotivoRejeicaoMeta(existente.motivo_rejeicao);

        const patch = {
          meta_template_id: meta.id,
          meta_template_name: meta.name,
          status: novoStatus,
          categoria: categoriaMeta,
          idioma: idiomaMeta,
          componentes: componentesMeta,
          motivo_rejeicao: motivoMeta,
          ultima_sincronizacao: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (novoStatus === "aprovado" && !existente.aprovado_em) patch.aprovado_em = new Date().toISOString();

        await supabase.from("templates_waba").update(patch).eq("id", existente.id);
        if (dadosMudaram) {
          atualizados++;
          console.log(`[Sync] Template ${existente.id} "${meta.name}" atualizado pela Meta: status=${novoStatus}, categoria=${categoriaMeta}`);
        } else {
          mantidos++;
        }

        if (statusMudou && novoStatus === "aprovado") {
          await supabase.from("notificacoes_workspace").insert([{
            workspace_id: existente.workspace_id, tipo: "template_aprovado",
            titulo: "✅ Template aprovado!",
            mensagem: `Seu template "${existente.nome_amigavel || existente.meta_template_name}" foi aprovado pela Meta.`,
            icone: "✅", cor: "#16a34a", link: "/chatbot/templates"
          }]);
          console.log(`✅ [Template ${existente.id}] APROVADO!`);
        } else if (statusMudou && novoStatus === "rejeitado") {
          await supabase.from("notificacoes_workspace").insert([{
            workspace_id: existente.workspace_id, tipo: "template_rejeitado",
            titulo: "❌ Template rejeitado",
            mensagem: `"${existente.nome_amigavel || existente.meta_template_name}" foi rejeitado: ${motivoMeta || "motivo não informado"}`,
            icone: "❌", cor: "#dc2626", link: "/chatbot/templates"
          }]);
          console.log(`❌ [Template ${existente.id}] REJEITADO: ${meta.rejected_reason}`);
        }
      }
    }

    console.log(`✅ [WABA ${canal.waba_id}] Sync OK: ${importados} importados, ${atualizados} atualizados, ${mantidos} mantidos (${templatesMeta.length} na Meta)`);
    return { ok: true, count: templatesMeta.length, importados, atualizados, mantidos };
  } catch (e) {
    console.error(`❌ Erro sincronizando canal ${canalId}:`, e.message);
    return { ok: false, motivo: e.message };
  }
}

async function sincronizarTodosTemplates() {
  try {
    const { data: canais } = await supabase.from("conexoes").select("id").eq("tipo", "waba");
    if (!canais || canais.length === 0) return;

    console.log(`🔄 [Sync Templates] Iniciando sync de ${canais.length} canal(is) WABA...`);
    for (const c of canais) {
      try { await sincronizarCanalTemplates(c.id); }
      catch (e) { console.error(`Erro canal ${c.id}:`, e.message); }
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log(`✅ [Sync Templates] Concluído.`);
  } catch (e) {
    console.error("Erro geral no sync de templates:", e.message);
  }
}

setInterval(sincronizarTodosTemplates, 30 * 60 * 1000);
setTimeout(sincronizarTodosTemplates, 60 * 1000);

app.get("/templates/listar", async (req, res) => {
  const { workspaceId, canalId, apenasAprovados } = req.query;
  // 🔒 MULTI-TENANT: workspaceId obrigatório (já estava na session anterior).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  try {
    let query = supabase.from("templates_waba").select("*").eq("workspace_id", workspaceId);
    if (canalId) query = query.eq("canal_id", parseInt(canalId));
    if (apenasAprovados === "true") query = query.eq("status", "aprovado");
    query = query.order("created_at", { ascending: false });
    const { data } = await query;
    res.json({ success: true, templates: data || [] });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

console.log(`📨 Worker de templates WABA ativo (sync a cada 30min)`);

// ═════════════════════════════════════════════════════════════════════
// 📞 MÓDULO VOIP — FASE 1: conexões por workspace (BYOC)
// ═════════════════════════════════════════════════════════════════════

// Helper: testa credenciais do Twilio

  Object.assign(ctx, {
    metaTemplateAPI,
    mapearStatusMeta,
    normalizarMotivoRejeicaoMeta,
    sincronizarCanalTemplates,
    sincronizarTodosTemplates
  });
  return ctx;
};
