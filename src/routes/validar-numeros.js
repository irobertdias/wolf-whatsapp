module.exports = function carregar_validar_numeros(ctx) {
  let {
    app,
    sessoes,
    crypto,
    fs,
    path,
    ROOT_DIR,
    validarCanalDoWorkspace,
    getConfigCanal,
  } = ctx;

  // Jobs em memória, igual ao padrão de jobsRecuperacao (canais.js).
  // Cada job guarda o progresso pra ser consultado via polling pelo front.
  const jobsValidacao = new Map();
  const jobsEmExecucao = new Set();
  const LIMITE_NUMEROS_POR_JOB = 500;
  const ESPERA_MIN_MS = 700;
  const ESPERA_MAX_MS = 1500;
  const JOBS_DIR = path.join(ROOT_DIR, ".runtime", "validacoes-numeros");

  function caminhoJob(jobId) {
    return path.join(JOBS_DIR, String(jobId).replace(/[^a-zA-Z0-9-]/g, "") + ".json");
  }

  function persistirJob(job) {
    try {
      fs.mkdirSync(JOBS_DIR, { recursive: true });
      const destino = caminhoJob(job.id);
      const temporario = destino + "." + process.pid + ".tmp";
      fs.writeFileSync(temporario, JSON.stringify(job), "utf8");
      fs.renameSync(temporario, destino);
    } catch (erro) {
      console.error("[Validacao numeros] Nao foi possivel persistir job " + job.id + ":", erro.message);
    }
  }

  function carregarJobPersistido(jobId) {
    try {
      const arquivo = caminhoJob(jobId);
      if (!fs.existsSync(arquivo)) return null;
      const job = JSON.parse(fs.readFileSync(arquivo, "utf8"));
      if (!job?.id || !Array.isArray(job.fila)) return null;
      jobsValidacao.set(String(job.id), job);
      return job;
    } catch (erro) {
      console.error("[Validacao numeros] Nao foi possivel recuperar job " + jobId + ":", erro.message);
      return null;
    }
  }

  const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const esperaAleatoria = () => esperar(ESPERA_MIN_MS + Math.floor(Math.random() * (ESPERA_MAX_MS - ESPERA_MIN_MS)));

  // Normaliza pro formato que o whatsapp-web.js espera: só dígitos, com DDI.
  // Números colados sem DDI (padrão BR: DDD + 8/9 dígitos = 10 ou 11 dígitos)
  // recebem o 55 na frente. Fora desse padrão, é tratado como "formato inválido"
  // em vez de arriscar checar um número que nunca foi digitado direito.
  function normalizarParaChecagem(numeroBruto) {
    const somenteDigitos = String(numeroBruto || "").replace(/\D/g, "");
    if (somenteDigitos.length < 10 || somenteDigitos.length > 13) {
      return { valido: false, numero: somenteDigitos || String(numeroBruto || "").trim() };
    }
    if (somenteDigitos.length === 10 || somenteDigitos.length === 11) {
      return { valido: true, numero: `55${somenteDigitos}` };
    }
    return { valido: true, numero: somenteDigitos };
  }

  function jobValidacaoPublico(job) {
    return {
      id: job.id,
      status: job.status,
      total: job.total,
      processados: job.processados,
      comWhatsapp: job.comWhatsapp,
      semWhatsapp: job.semWhatsapp,
      invalidos: job.invalidos,
      erro: job.erro || null,
      criadoEm: job.criadoEm,
      concluidoEm: job.concluidoEm || null,
    };
  }

  async function processarJobValidacao(job, canalId) {
    if (jobsEmExecucao.has(job.id)) return;
    jobsEmExecucao.add(job.id);
    try {
      job.status = "processando";
      job.erro = null;
      persistirJob(job);

      for (let indice = Number(job.processados || 0); indice < job.fila.length; indice++) {
        const item = job.fila[indice];
        const sessaoAtual = sessoes[canalId];
        if (!sessaoAtual || sessaoAtual.status !== "conectado" || !sessaoAtual.client) {
          job.status = "erro";
          job.erro = "O canal desconectou durante a validacao. Reconecte e tente novamente: o progresso ja realizado foi preservado.";
          job.concluidoEm = new Date().toISOString();
          persistirJob(job);
          return;
        }

        try {
          const numberId = await sessaoAtual.client.getNumberId(item.numero);
          if (numberId) {
            job.comWhatsapp.push({ original: item.original, numero: item.numero });
          } else {
            job.semWhatsapp.push({ original: item.original, numero: item.numero });
          }
        } catch (e) {
          job.semWhatsapp.push({ original: item.original, numero: item.numero, erroChecagem: e.message });
        }

        job.processados++;
        persistirJob(job);
        await esperaAleatoria();
      }

      job.status = "concluido";
      job.concluidoEm = new Date().toISOString();
      persistirJob(job);
    } finally {
      jobsEmExecucao.delete(job.id);
    }
  }

  app.post("/validar-numeros", async (req, res) => {
    const { canalId, workspaceId, numeros } = req.body || {};
    if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
    if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório" });
    if (!Array.isArray(numeros) || numeros.length === 0) {
      return res.status(400).json({ success: false, error: "Envie uma lista de números (array não vazio)" });
    }
    if (numeros.length > LIMITE_NUMEROS_POR_JOB) {
      return res.status(400).json({
        success: false,
        error: `Máximo de ${LIMITE_NUMEROS_POR_JOB} números por validação. Divida a lista em partes menores.`,
      });
    }

    const v = await validarCanalDoWorkspace(canalId, workspaceId);
    if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

    try {
      const config = await getConfigCanal(canalId);
      if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
      if (config.tipo !== "webjs") {
        return res.status(400).json({
          success: false,
          error: "Validação de lista só está disponível para canais WhatsApp Web (WABA não suporta essa checagem).",
        });
      }

      if (config.somenteValidacaoNumeros !== true && !config.modulos?.includes("validacao_numeros")) {
        return res.status(400).json({
          success: false,
          error: "Selecione um canal exclusivo de Validação de números. Canais de atendimento não podem ser usados nesta operação.",
        });
      }

      const sessao = sessoes[canalId];
      if (!sessao || sessao.status !== "conectado" || !sessao.client) {
        return res.status(409).json({ success: false, error: "Conecte o canal (WhatsApp Web) antes de validar a lista." });
      }

      // Sanitiza + separa formato inválido de já-de-cara, sem gastar checagem com a API.
      const invalidos = [];
      const filaValida = [];
      const vistos = new Set(); // dedupe pelo número normalizado
      for (const original of numeros) {
        const { valido, numero } = normalizarParaChecagem(original);
        if (!valido) {
          invalidos.push({ original, numero });
          continue;
        }
        if (vistos.has(numero)) continue;
        vistos.add(numero);
        filaValida.push({ original, numero });
      }

      const job = {
        id: crypto.randomUUID(),
        canalId: Number(canalId),
        workspaceId: String(workspaceId),
        status: "processando",
        total: filaValida.length,
        processados: 0,
        comWhatsapp: [],
        semWhatsapp: [],
        invalidos,
        fila: filaValida,
        criadoEm: new Date().toISOString(),
      };
      jobsValidacao.set(job.id, job);
      persistirJob(job);

      if (filaValida.length === 0) {
        job.status = "concluido";
        job.concluidoEm = new Date().toISOString();
        persistirJob(job);
      } else {
        processarJobValidacao(job, canalId).catch((erro) => {
          job.status = "erro";
          job.erro = erro.message;
          job.concluidoEm = new Date().toISOString();
          persistirJob(job);
        });
      }

      return res.status(202).json({ success: true, job: jobValidacaoPublico(job) });
    } catch (e) {
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  app.get("/validar-numeros/status", (req, res) => {
    const { jobId, workspaceId } = req.query || {};
    if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
    if (!jobId) return res.status(400).json({ success: false, error: "jobId obrigatório" });

    const job = jobsValidacao.get(String(jobId)) || carregarJobPersistido(jobId);
    if (!job) return res.status(404).json({ success: false, error: "Validação não encontrada ou já expirada" });
    if (String(job.workspaceId) !== String(workspaceId)) {
      return res.status(403).json({ success: false, error: "Essa validação não pertence a este workspace" });
    }

    if (job.status === "processando" && Number(job.processados || 0) < Number(job.total || 0)) {
      processarJobValidacao(job, job.canalId).catch((erro) => {
        job.status = "erro";
        job.erro = erro.message;
        job.concluidoEm = new Date().toISOString();
        persistirJob(job);
      });
    }

    return res.json({ success: true, job: jobValidacaoPublico(job) });
  });

  // Limpeza básica de jobs antigos (evita acumular memória em instância de longa duração).
  // Mantemos o resultado por 24h, inclusive no disco, para sobreviver a reinicios do PM2.
  setInterval(() => {
    const limite = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, job] of jobsValidacao.entries()) {
      const finalizado = job.status === "concluido" || job.status === "erro";
      if (finalizado && new Date(job.criadoEm).getTime() < limite) {
        jobsValidacao.delete(id);
        try { fs.unlinkSync(caminhoJob(id)); } catch (_) {}
      }
    }
  }, 15 * 60 * 1000);

  return ctx;
};