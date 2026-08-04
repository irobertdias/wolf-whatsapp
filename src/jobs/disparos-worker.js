module.exports = function carregar_disparos_worker(ctx) {
  let {
    sessoes,
    supabase,
    sessaoWebjsSalva,
    getConfigCanal,
    enviarTemplateWaba,
    enviarTextoWebjs,
    criarSessaoWebjs,
  } = ctx;

const DISPAROS_EM_PROGRESSO = new Set();

async function processarDisparo(disparoId) {
  if (DISPAROS_EM_PROGRESSO.has(disparoId)) {
    console.log(`⚠️ Disparo ${disparoId} já está sendo processado`);
    return;
  }
  DISPAROS_EM_PROGRESSO.add(disparoId);

  try {
    const { data: disparo } = await supabase.from("disparos").select("*").eq("id", disparoId).single();
    if (!disparo) { DISPAROS_EM_PROGRESSO.delete(disparoId); return; }
    if (disparo.status !== "rodando" && disparo.status !== "pendente") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    // 🗓️ Defesa em profundidade: se alguém chamar processarDisparo num agendado, ignora.
    if (disparo.agendado_para && new Date(disparo.agendado_para).getTime() > Date.now()) {
      console.log(`🗓️ [Disparo ${disparoId}] Agendado pra ${disparo.agendado_para} — ainda não chegou a hora, pulando`);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    if (disparo.tipo === "waba") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return processarDisparoWaba(disparoId);
    }

    console.log(`🚀 [Disparo ${disparoId}] Iniciando processamento WebJS (canal ${disparo.canal_id})`);

    if (disparo.status === "pendente") {
      await supabase.from("disparos").update({ status: "rodando", iniciado_em: new Date().toISOString() }).eq("id", disparoId);
    }

    let falhasSeguidas = 0;

    while (true) {
      const { data: atual } = await supabase.from("disparos").select("status, delay_min_seg, delay_max_seg, canal_id, mensagem, workspace_id").eq("id", disparoId).single();
      if (!atual || atual.status !== "rodando") {
        console.log(`⏸️ [Disparo ${disparoId}] Parou (status=${atual?.status})`);
        break;
      }

      let sessao = sessoes[atual.canal_id];
      if (!sessao) {
        if (sessaoWebjsSalva(atual.canal_id)) {
          console.log(`🔄 [Disparo ${disparoId}] Canal ${atual.canal_id} não está em memória, restaurando...`);
          const configCanal = await getConfigCanal(atual.canal_id);
          if (configCanal && configCanal.tipo === "webjs") {
            criarSessaoWebjs(configCanal);
            sessao = sessoes[atual.canal_id];
            for (let i = 0; i < 60; i++) {
              if (sessao?.status === "conectado") break;
              await new Promise(r => setTimeout(r, 500));
            }
          }
        }
      }

      if (!sessao || sessao.tipo !== "webjs" || sessao.status !== "conectado" || !sessao.client) {
        console.log(`⏸️ [Disparo ${disparoId}] Canal ${atual.canal_id} desconectado, pausando`);
        await supabase.from("disparos").update({ status: "pausado", pausado_motivo: "canal_desconectado" }).eq("id", disparoId);
        break;
      }

      const { data: contatos } = await supabase.from("disparo_contatos").select("*").eq("disparo_id", disparoId).eq("status", "pendente").order("id").limit(1);
      if (!contatos || contatos.length === 0) {
        const { data: stats } = await supabase.from("disparo_contatos").select("status").eq("disparo_id", disparoId);
        const total = stats?.length || 0;
        const enviados = stats?.filter(s => s.status === "enviado").length || 0;
        const falhas = stats?.filter(s => s.status === "falha").length || 0;
        await supabase.from("disparos").update({
          status: "concluido",
          finalizado_em: new Date().toISOString(),
          total_enviados: enviados,
          total_falhas: falhas
        }).eq("id", disparoId);
        console.log(`✅ [Disparo ${disparoId}] CONCLUÍDO: ${enviados}/${total} enviados, ${falhas} falhas`);
        break;
      }

      if (!sessao._warmedUp) {
        try {
          console.log(`🔥 [Disparo ${disparoId}] Aquecendo Store do WhatsApp Web...`);
          await Promise.race([
            sessao.client.getChats(),
            new Promise((_, rej) => setTimeout(() => rej(new Error("warm-up timeout 10s")), 10000))
          ]);
          console.log(`🔥 [Disparo ${disparoId}] Store pronto!`);
        } catch (eWarm) {
          console.log(`⚠️ [Disparo ${disparoId}] Warm-up falhou (${eWarm.message}) — seguindo sem ele`);
        }
        sessao._warmedUp = true;
      }

      const contato = contatos[0];
      const numeroSanitizado = String(contato.numero).replace(/\D/g, "");

      // 💰 Se o contato tem vars, substitui {{var}} na mensagem (cobrança personalizada).
      //    Se não tem (disparo clássico), usa a mensagem como está.
      let msgFinal = atual.mensagem;
      if (contato.vars && typeof contato.vars === "object") {
        msgFinal = msgFinal.replace(/\{\{(\w+)\}\}/g, (_, k) => {
          const v = contato.vars[k];
          return (v === undefined || v === null) ? "" : String(v);
        });
      }

      const resEnvio = await enviarTextoWebjs(sessao.client, numeroSanitizado, msgFinal, { timeoutMs: 20000 });
      const sucesso = resEnvio.success;
      const erroMsg = resEnvio.error || null;

      if (sucesso) {
        await supabase.from("disparo_contatos").update({ status: "enviado", enviado_em: new Date().toISOString() }).eq("id", contato.id);
        await supabase.from("mensagens").insert([{
          numero: numeroSanitizado, mensagem: msgFinal, de: "humano",
          workspace_id: atual.workspace_id, canal_id: atual.canal_id
        }]);
        console.log(`📤 [Disparo ${disparoId}] ✅ ${numeroSanitizado} (via ${resEnvio.via})`);
        falhasSeguidas = 0;
      } else {
        await supabase.from("disparo_contatos").update({ status: "falha", erro: erroMsg || "erro desconhecido" }).eq("id", contato.id);
        console.log(`📤 [Disparo ${disparoId}] ❌ ${numeroSanitizado}: ${erroMsg}`);
        falhasSeguidas++;

        if (falhasSeguidas >= 3) {
          console.log(`⛔ [Disparo ${disparoId}] 3 falhas seguidas, PAUSANDO`);
          await supabase.from("disparos").update({ status: "pausado", pausado_motivo: "muitas_falhas" }).eq("id", disparoId);
          break;
        }
      }

      const { count: totalEnviados } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "enviado");
      const { count: totalFalhas } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "falha");
      await supabase.from("disparos").update({ total_enviados: totalEnviados || 0, total_falhas: totalFalhas || 0 }).eq("id", disparoId);

      const delayMs = (Math.floor(Math.random() * (atual.delay_max_seg - atual.delay_min_seg + 1)) + atual.delay_min_seg) * 1000;
      console.log(`⏳ [Disparo ${disparoId}] Aguardando ${Math.round(delayMs/1000)}s...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  } catch (e) {
    console.error(`❌ [Disparo ${disparoId}] Erro:`, e.message);
    await supabase.from("disparos").update({ status: "erro", erro_msg: e.message }).eq("id", disparoId);
  }

  DISPAROS_EM_PROGRESSO.delete(disparoId);
}

// ═════════════════════════════════════════════════════════════════════
// 🚀 WORKER DE DISPAROS EM MASSA — WABA (API OFICIAL) — intacto
// ═════════════════════════════════════════════════════════════════════

async function processarDisparoWaba(disparoId) {
  if (DISPAROS_EM_PROGRESSO.has(disparoId)) return;
  DISPAROS_EM_PROGRESSO.add(disparoId);

  try {
    const { data: disparo } = await supabase.from("disparos").select("*").eq("id", disparoId).single();
    if (!disparo) { DISPAROS_EM_PROGRESSO.delete(disparoId); return; }
    if (disparo.status !== "rodando" && disparo.status !== "pendente") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    // 🗓️ Defesa em profundidade: se alguém chamar processarDisparoWaba num agendado, ignora.
    if (disparo.agendado_para && new Date(disparo.agendado_para).getTime() > Date.now()) {
      console.log(`🗓️ [Disparo WABA ${disparoId}] Agendado pra ${disparo.agendado_para} — ainda não chegou a hora, pulando`);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    console.log(`🚀 [Disparo WABA ${disparoId}] Iniciando (canal ${disparo.canal_id}, template ${disparo.template_name})`);

    if (disparo.status === "pendente") {
      await supabase.from("disparos").update({ status: "rodando", iniciado_em: new Date().toISOString() }).eq("id", disparoId);
    }

    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", disparo.canal_id).eq("tipo", "waba").single();
    if (!canal || !canal.phone_number_id || !canal.token_waba) {
      console.log(`❌ [Disparo WABA ${disparoId}] Canal sem credenciais WABA`);
      await supabase.from("disparos").update({ status: "erro", erro_msg: "Canal sem credenciais WABA" }).eq("id", disparoId);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    const configEnvio = {
      phone_number_id: canal.phone_number_id,
      token: canal.token_waba
    };

    let falhasSeguidas = 0;

    while (true) {
      const { data: atual } = await supabase.from("disparos").select("status, delay_min_seg, delay_max_seg").eq("id", disparoId).single();
      if (!atual || atual.status !== "rodando") {
        console.log(`⏸️ [Disparo WABA ${disparoId}] Parou (status=${atual?.status})`);
        break;
      }

      const { data: contatos } = await supabase.from("disparo_contatos").select("*").eq("disparo_id", disparoId).eq("status", "pendente").order("id").limit(1);
      if (!contatos || contatos.length === 0) {
        const { data: stats } = await supabase.from("disparo_contatos").select("status").eq("disparo_id", disparoId);
        const enviados = stats?.filter(s => s.status === "enviado").length || 0;
        const falhas = stats?.filter(s => s.status === "falha").length || 0;
        await supabase.from("disparos").update({
          status: "concluido", finalizado_em: new Date().toISOString(),
          total_enviados: enviados, total_falhas: falhas
        }).eq("id", disparoId);
        console.log(`✅ [Disparo WABA ${disparoId}] CONCLUÍDO: ${enviados} enviados, ${falhas} falhas`);
        break;
      }

      const contato = contatos[0];
      const numeroSanitizado = String(contato.numero).replace(/\D/g, "");

      const components = [];
      try {
        const templateComps = disparo.template_components || [];
        const varsFixas = disparo.template_vars_fixas || {};
        const varsContato = contato.variaveis || {};

        for (const comp of templateComps) {
          if (comp.type === "BODY" && comp.text) {
            const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
            if (vars.length > 0) {
              const parameters = vars.map(varNum => ({
                type: "text",
                text: String(varsContato[varNum] ?? varsFixas[varNum] ?? `{{${varNum}}}`)
              }));
              components.push({ type: "body", parameters });
            }
          }
          if (comp.type === "HEADER" && comp.format === "TEXT" && comp.text) {
            const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
            if (vars.length > 0) {
              const parameters = vars.map(varNum => ({
                type: "text",
                text: String(varsContato[varNum] ?? varsFixas[varNum] ?? `{{${varNum}}}`)
              }));
              components.push({ type: "header", parameters });
            }
          }
        }
      } catch (e) { console.error(`[Disparo WABA ${disparoId}] Erro ao montar vars:`, e.message); }

      let sucesso = false;
      let erroMsg = null;
      let erroCode = null;
      let providerMessageId = null;

      try {
        const resposta = await enviarTemplateWaba(configEnvio, numeroSanitizado, disparo.template_name, disparo.template_language || "pt_BR", components);
        sucesso = true;
        providerMessageId = resposta?.messages?.[0]?.id || null;
      } catch (e) {
        erroMsg = e.message || String(e);
        erroCode = e.code ? String(e.code) : null;
      }

      if (sucesso) {
        await supabase.from("disparo_contatos").update({
          status: "enviado",
          enviado_em: new Date().toISOString(),
          provider_message_id: providerMessageId,
        }).eq("id", contato.id);
        let previewMsg = `[Template: ${disparo.template_name}]`;
        try {
          const bodyComp = (disparo.template_components || []).find(c => c.type === "BODY");
          if (bodyComp?.text) {
            let txt = bodyComp.text;
            const varsFixas = disparo.template_vars_fixas || {};
            const varsContato = contato.variaveis || {};
            txt = txt.replace(/\{\{(\d+)\}\}/g, (match, num) => varsContato[num] ?? varsFixas[num] ?? match);
            previewMsg = txt;
          }
        } catch (e) {}
        await supabase.from("mensagens").insert([{
          numero: numeroSanitizado, mensagem: previewMsg, de: "humano",
          workspace_id: disparo.workspace_id, canal_id: disparo.canal_id,
          provider_message_id: providerMessageId,
          status_entrega: "enviado"
        }]);
        console.log(`📤 [Disparo WABA ${disparoId}] ✅ ${numeroSanitizado} (wamid: ${providerMessageId?.substring(0, 20)}...)`);
        falhasSeguidas = 0;
      } else {
        await supabase.from("disparo_contatos").update({
          status: "falha",
          erro: erroMsg || "erro desconhecido",
          erro_code: erroCode,
        }).eq("id", contato.id);
        console.log(`📤 [Disparo WABA ${disparoId}] ❌ ${numeroSanitizado}: ${erroMsg}`);
        falhasSeguidas++;
        if (falhasSeguidas >= 5) {
          console.log(`⛔ [Disparo WABA ${disparoId}] 5 falhas seguidas, PAUSANDO`);
          await supabase.from("disparos").update({
            status: "pausado",
            pausado_motivo: "muitas_falhas",
            erro_msg: erroMsg || "Muitas falhas seguidas no envio",
          }).eq("id", disparoId);
          break;
        }
      }

      const { count: totalEnviados } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "enviado");
      const { count: totalFalhas } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "falha");
      await supabase.from("disparos").update({ total_enviados: totalEnviados || 0, total_falhas: totalFalhas || 0 }).eq("id", disparoId);

      const delayMs = (Math.floor(Math.random() * (atual.delay_max_seg - atual.delay_min_seg + 1)) + atual.delay_min_seg) * 1000;
      if (delayMs > 0) {
        console.log(`⏳ [Disparo WABA ${disparoId}] Aguardando ${Math.round(delayMs/1000)}s...`);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  } catch (e) {
    console.error(`❌ [Disparo WABA ${disparoId}] Erro:`, e.message);
    await supabase.from("disparos").update({ status: "erro", erro_msg: e.message }).eq("id", disparoId);
  }

  DISPAROS_EM_PROGRESSO.delete(disparoId);
}

async function retomarDisparosAposReinicio() {
  try {
    const { data: disparos } = await supabase.from("disparos").select("*").in("status", ["rodando"]);
    if (disparos && disparos.length > 0) {
      console.log(`🔄 Retomando ${disparos.length} disparo(s) interrompido(s) pelo reinício...`);
      for (const d of disparos) {
        console.log(`▶️ Retomando disparo ${d.id} (canal ${d.canal_id}, tipo ${d.tipo || 'webjs'})`);
        setTimeout(() => processarDisparo(d.id), 5000);
      }
    }
  } catch (e) { console.error("Erro ao retomar disparos:", e.message); }
}

// ─── 🗓️ SCHEDULER DE DISPAROS AGENDADOS ──────────────────────────────────────
// Roda a cada 30s. Busca disparos pendentes cujo agendado_para já passou e dispara.
// Tolerante: se a coluna agendado_para não existir (migration não rodada), só avisa e segue.
async function tickDisparosAgendados() {
  try {
    const agoraISO = new Date().toISOString();
    const { data: prontos, error } = await supabase.from("disparos")
      .select("id, tipo, agendado_para, workspace_id")
      .eq("status", "pendente")
      .not("agendado_para", "is", null)
      .lte("agendado_para", agoraISO)
      .limit(50);
    if (error) {
      if (String(error.message || "").toLowerCase().includes("agendado_para")) {
        console.warn(`⚠️ [Scheduler] coluna disparos.agendado_para não existe — rode migration-disparos-agendamento.sql`);
      } else {
        console.error("❌ [Scheduler] erro:", error.message);
      }
      return;
    }
    if (!prontos || prontos.length === 0) return;
    for (const d of prontos) {
      if (DISPAROS_EM_PROGRESSO.has(d.id)) continue;
      console.log(`🗓️ [Scheduler] Disparo ${d.id} chegou na hora marcada (${d.agendado_para}) — disparando ${d.tipo || "webjs"}`);
      if (d.tipo === "waba") processarDisparoWaba(d.id);
      else processarDisparo(d.id);
    }
  } catch (e) {
    console.error("❌ [Scheduler] exception:", e.message);
  }
}
setInterval(tickDisparosAgendados, 30000);
setTimeout(tickDisparosAgendados, 15000);
console.log(`🗓️ Scheduler de disparos agendados ativo (tick a cada 30s)`);

// ─── ROTAS DE DISPAROS ───────────────────────────────────────────────────────

  Object.assign(ctx, {
    processarDisparo,
    processarDisparoWaba,
    retomarDisparosAposReinicio,
    tickDisparosAgendados
  });
  return ctx;
};
