module.exports = function carregar_templates(ctx) {
  let {
    app,
    supabase,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    metaTemplateAPI,
    mapearStatusMeta,
    normalizarMotivoRejeicaoMeta,
    sincronizarCanalTemplates
  } = ctx;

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
  return ctx;
};
