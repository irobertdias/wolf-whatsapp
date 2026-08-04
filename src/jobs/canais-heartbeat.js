module.exports = function carregar_canais_heartbeat(ctx) {
  let {
    sessoes,
    LocalAuth,
    supabase,
    sessaoWebjsSalva,
    reconectarCanalSilencioso
  } = ctx;

async function atualizarStatusCanal(canalId, status, numero = "") {
  try {
    await supabase.from("conexoes").update({ status, numero: numero || "" }).eq("id", canalId);
    console.log(`ðŸ”„ Canal ${canalId} atualizado: ${status}${numero ? " (" + numero + ")" : ""}`);
  } catch (e) { console.error(`âŒ Erro ao atualizar canal ${canalId}:`, e.message); }
}

async function sincronizarStatusPeriodicamente() {
  try {
    for (const canalId of Object.keys(sessoes)) {
      const sessao = sessoes[canalId];
      // A sessao pode ser removida por uma reconexao entre Object.keys() e esta leitura.
      if (!sessao || sessao.tipo !== "webjs") continue;
      const statusReal = sessao.status === "conectado" ? "conectado" : "desconectado";
      const numeroReal = sessao.numeroConectado || "";
      const { data } = await supabase.from("conexoes").select("status, numero").eq("id", canalId).single();
      if (data && (data.status !== statusReal || (statusReal === "conectado" && data.numero !== numeroReal))) {
        await atualizarStatusCanal(canalId, statusReal, numeroReal);
      }
    }
  } catch (e) { console.error("Erro no sync periÃ³dico:", e.message); }
}

setInterval(sincronizarStatusPeriodicamente, 30000);
// ðŸ”§ FIX: HEARTBEAT WATCHDOG â€” detecta Chromium zumbi e auto-reconecta
// Problema: Chromium perde a conexÃ£o WebSocket com WhatsApp mas NÃƒO dispara
// o evento "disconnected". Status fica "conectado" mas mensagens param de chegar.
// SÃ³ resolve reconectando manualmente â†’ isso aqui automatiza.
//
// A cada 90 segundos, tenta executar um comando simples no Puppeteer.
// Se falhar ou demorar mais de 15s, dispara auto-reconexÃ£o silenciosa.
// ðŸ” Contador de falhas consecutivas por canal. O getState() do whatsapp-web.js
// Ã© instÃ¡vel (devolve null/estado transitÃ³rio mesmo conectado), entÃ£o sÃ³
// reconectamos apÃ³s VÃRIAS falhas seguidas â€” evita tempestade de reconexÃ£o.
const heartbeatFalhas = {};
const HEARTBEAT_LIMITE_FALHAS = 3; // 3 falhas seguidas (~4,5 min) antes de reconectar

async function heartbeatCanais() {
  for (const canalId of Object.keys(sessoes)) {
    const sessao = sessoes[canalId];
    // Reconexao/reset pode apagar a entrada enquanto o heartbeat percorre as chaves.
    if (!sessao || sessao.tipo !== "webjs" || sessao.status !== "conectado" || !sessao.client) continue;

    try {
      // Testa se Puppeteer responde (comando mais leve possÃ­vel)
      const alive = await Promise.race([
        sessao.client.pupPage.evaluate(() => 1),
        new Promise((_, rej) => setTimeout(() => rej(new Error("heartbeat timeout 15s")), 15000))
      ]);

      // Puppeteer respondeu â€” agora verifica se WhatsApp tÃ¡ realmente conectado
      const estado = await Promise.race([
        sessao.client.getState(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("getState timeout 15s")), 15000))
      ]);

      if (estado === "CONNECTED") {
        // Tudo certo â€” zera o contador de falhas desse canal
        heartbeatFalhas[canalId] = 0;
      } else {
        // Estado transitÃ³rio (null, OPENING, etc.) â€” conta strike, NÃƒO reconecta na hora
        heartbeatFalhas[canalId] = (heartbeatFalhas[canalId] || 0) + 1;
        console.log(`ðŸ’“ [Heartbeat] Canal ${canalId} (${sessao.nome}): estado=${estado} â€” strike ${heartbeatFalhas[canalId]}/${HEARTBEAT_LIMITE_FALHAS}`);
        if (heartbeatFalhas[canalId] >= HEARTBEAT_LIMITE_FALHAS) {
          heartbeatFalhas[canalId] = 0;
          ctx.reconectarCanalSilencioso(canalId, `heartbeat: estado=${estado} (${HEARTBEAT_LIMITE_FALHAS}x seguidas)`).catch(() => {});
        }
      }
    } catch (e) {
      // Timeout/erro â€” tambÃ©m conta como strike, nÃ£o reconecta de cara
      heartbeatFalhas[canalId] = (heartbeatFalhas[canalId] || 0) + 1;
      console.log(`ðŸ’“ [Heartbeat] Canal ${canalId} (${sessao.nome}): falhou (${e.message}) â€” strike ${heartbeatFalhas[canalId]}/${HEARTBEAT_LIMITE_FALHAS}`);
      if (heartbeatFalhas[canalId] >= HEARTBEAT_LIMITE_FALHAS) {
        heartbeatFalhas[canalId] = 0;
        ctx.reconectarCanalSilencioso(canalId, `heartbeat: ${e.message} (${HEARTBEAT_LIMITE_FALHAS}x seguidas)`).catch(() => {});
      }
    }
  }
}

// Roda a cada 90 segundos (nÃ£o sobrecarrega, mas detecta zumbi em no mÃ¡ximo ~2min)
setInterval(heartbeatCanais, 90000);
// Primeira checagem 2 minutos apÃ³s boot (dÃ¡ tempo dos canais inicializarem)
setTimeout(heartbeatCanais, 120000);
console.log(`ðŸ’“ Heartbeat watchdog ativo (checagem a cada 90s)`);

// Auto-rescue de canais WebJS que aparecem como desconectados, mas ainda tÃªm sessÃ£o LocalAuth salva.
// Isso evita ter que clicar em "Reconectar" todo dia quando o WhatsApp Web derruba o Chromium.
const autoReconnectEmAndamento = new Set();
const autoReconnectUltimaTentativa = {};
const AUTO_RECONNECT_COOLDOWN_MS = 5 * 60 * 1000;
let autoResgateRodando = false;

async function autoResgatarCanaisWebjsSalvos() {
  // Nao disputa CPU com a restauracao inicial e nao permite duas varreduras
  // simultaneas quando uma reconexao demora mais que o intervalo do worker.
  if (ctx.restauracaoWebjsEmAndamento || autoResgateRodando) return;
  autoResgateRodando = true;

  try {
    const { data: canais, error } = await supabase
      .from("conexoes")
      .select("id, nome, tipo, status, workspace_id")
      .eq("tipo", "webjs");
    if (error) {
      console.warn("[auto-rescue] Erro ao buscar canais:", error.message);
      return;
    }

    for (const canal of (canais || [])) {
      const canalId = String(canal.id);
      if (!sessaoWebjsSalva(canalId)) continue;
      if (autoReconnectEmAndamento.has(canalId)) continue;

      const sessao = sessoes[canalId];
      const statusMemoria = sessao?.status || "sem_sessao";
      const statusBanco = canal.status || "desconhecido";
      const jaConectado = sessao?.tipo === "webjs" && sessao.status === "conectado" && sessao.client;
      const emBootOuQr = ["inicializando", "aguardando_qr"].includes(statusMemoria);
      if (jaConectado || emBootOuQr) continue;
      if (statusBanco === "conectado" && statusMemoria !== "desconectado" && statusMemoria !== "sem_sessao") continue;

      const ultima = autoReconnectUltimaTentativa[canalId] || 0;
      if (Date.now() - ultima < AUTO_RECONNECT_COOLDOWN_MS) continue;
      autoReconnectUltimaTentativa[canalId] = Date.now();

      autoReconnectEmAndamento.add(canalId);
      console.log("[auto-rescue] Canal " + canalId + " (" + (canal.nome || "sem nome") + "): banco=" + statusBanco + ", memoria=" + statusMemoria + ". Recuperando em sequencia...");
      try {
        await ctx.reconectarCanalSilencioso(canalId, "auto-rescue: banco=" + statusBanco + ", memoria=" + statusMemoria);
      } catch (e) {
        console.error("[auto-rescue] Canal " + canalId + ":", e.message);
      } finally {
        autoReconnectEmAndamento.delete(canalId);
      }

      // Da espaco ao servidor entre Chromiums, inclusive quando uma tentativa falha.
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  } catch (e) {
    console.error("[auto-rescue] Erro geral:", e.message);
  } finally {
    autoResgateRodando = false;
  }
}
setInterval(autoResgatarCanaisWebjsSalvos, 60000);
setTimeout(autoResgatarCanaisWebjsSalvos, 45000);
console.log("ðŸ›Ÿ Auto-rescue WebJS ativo (reconecta sessÃµes salvas desconectadas a cada 60s)");


// â”€â”€â”€ MENSAGENS (LÃ“GICA DE ATENDENTE INTELIGENTE) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// ðŸŽ¯ ROLETA DE DISTRIBUIÃ‡ÃƒO â€” distribui leads entrantes automaticamente
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// Retorna o email do atendente escolhido, ou null se nÃ£o deve distribuir.
// Chamada sÃ³ quando um atendimento NOVO estÃ¡ sendo criado (primeiro contato
// do cliente, sem bot nem humano definido).

  Object.assign(ctx, {
    atualizarStatusCanal,
    sincronizarStatusPeriodicamente,
    heartbeatFalhas,
    HEARTBEAT_LIMITE_FALHAS,
    heartbeatCanais,
    autoReconnectEmAndamento,
    autoReconnectUltimaTentativa,
    AUTO_RECONNECT_COOLDOWN_MS,
    autoResgatarCanaisWebjsSalvos
  });
  return ctx;
};


