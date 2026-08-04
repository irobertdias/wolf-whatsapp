module.exports = function carregar_startup(ctx) {
  let {
    AUDIOS_DIR,
    app,
    supabase,
    sessaoWebjsSalva,
    getConfigCanal,
    criarSessaoWebjs,
    criarSessaoWaba,
    retomarDisparosAposReinicio
  } = ctx;

async function restaurarCanaisWebjsNoBoot(canais) {
  const comSessao = canais.filter(canal => sessaoWebjsSalva(canal.id));
  const semSessao = canais.filter(canal => !sessaoWebjsSalva(canal.id));

  for (const canal of semSessao) {
    console.log("[boot] Canal " + canal.id + " (" + canal.nome + ") sem sessao salva - aguardando QR");
  }
  if (comSessao.length === 0) return;

  // Um Chromium por vez. Iniciar varios clientes em paralelo satura CPU/RAM,
  // faz Runtime.callFunctionOn expirar e deixa inclusive /audios sem resposta.
  ctx.restauracaoWebjsEmAndamento = true;
  console.log("[boot] Restaurando " + comSessao.length + " canal(is) WebJS em sequencia");

  try {
    for (let indice = 0; indice < comSessao.length; indice++) {
      const canal = comSessao[indice];
      try {
        const config = await getConfigCanal(canal.id);
        if (!config) continue;

        console.log("[boot] " + (indice + 1) + "/" + comSessao.length + " - restaurando canal " + canal.id + " (" + canal.nome + ")");
        const sessao = criarSessaoWebjs(config);

        // criarSessaoWebjs e nao bloqueante; aguardar a promise e o que torna
        // a restauracao realmente serial, em vez de apenas espacada.
        if (sessao?.inicializacaoPromise) {
          await sessao.inicializacaoPromise;
        }
      } catch (erro) {
        console.error("[boot] Canal " + canal.id + ": falha ao restaurar:", erro.message);
      }

      if (indice + 1 < comSessao.length) {
        await new Promise(resolve => setTimeout(resolve, 2500));
      }
    }

    console.log("[boot] Restauracao sequencial dos canais WebJS concluida");
  } finally {
    ctx.restauracaoWebjsEmAndamento = false;
  }
}
app.listen(process.env.PORT || 3001, async () => {
  console.log(`🚀 Wolf WhatsApp rodando na porta ${process.env.PORT || 3001}`);
  console.log(`🐺 Motor de fluxos ativo! | 🎤 Áudios: ${AUDIOS_DIR}`);
  console.log(`🔒 Blindagem multi-tenant ATIVA — todos os endpoints validam workspace_id`);
  try {
    await supabase.from("conexoes").update({ status: "desconectado", numero: "" }).eq("status", "conectado").eq("tipo", "webjs");
    console.log(`🧹 Canais WebJS resetados!`);

    const { data: canais } = await supabase.from("conexoes").select("*").order("created_at", { ascending: true });
    if (canais && canais.length > 0) {
      const wabas = canais.filter(c => c.tipo === "waba");
      const webjs = canais.filter(c => c.tipo === "webjs");
      console.log(`🔄 ${canais.length} canal(is) no banco: ${wabas.length} WABA (carregar), ${webjs.length} WebJS (lazy)`);

      for (const c of wabas) {
        const config = await getConfigCanal(c.id);
        if (!config) continue;
        console.log(`▶️ Canal ${c.id} (${c.nome}) | Tipo: waba | WS: ${c.workspace_id}`);
        criarSessaoWaba(config);
      }

      // A restauração roda fora do callback de boot e em lotes pequenos. Assim a
      // API fica disponível imediatamente e os Chromiums não abrem todos juntos.
      restaurarCanaisWebjsNoBoot(webjs).catch(erro => {
        console.error("❌ Erro ao restaurar canais WebJS no boot:", erro.message);
      });
    } else { console.log(`ℹ️ Nenhum canal no banco ainda`); }

    setTimeout(retomarDisparosAposReinicio, 10000);
  } catch (e) { console.error("Erro ao inicializar:", e.message); }
});

  Object.assign(ctx, {
    restaurarCanaisWebjsNoBoot
  });
  return ctx;
};
