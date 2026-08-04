"use strict";

const BUCKET_DOCUMENTOS = "documentos-clientes";
const EXTENSOES_PERMITIDAS = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".pdf", ".txt", ".csv", ".json", ".md", ".rtf",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
]);
const MIME_TYPES = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json",
  ".md": "text/markdown", ".rtf": "application/rtf", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function normalizarTexto(valor) {
  return String(valor || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}
function segmentoSeguro(valor, fallback = "item") {
  const limpo = normalizarTexto(valor).replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 100);
  return limpo || fallback;
}
function mimePorExtensao(extensao) { return MIME_TYPES[extensao] || "application/octet-stream"; }
function listaAnexos(valor) {
  if (Array.isArray(valor)) return valor.filter(item => item && typeof item === "object");
  if (valor && typeof valor === "object") return [valor];
  if (typeof valor === "string") { try { return listaAnexos(JSON.parse(valor)); } catch {} }
  return [];
}
function regrasConfiguradas(dados) {
  return (Array.isArray(dados?.arquivos_salvar_regras) ? dados.arquivos_salvar_regras : [])
    .map(regra => ({
      id: String(regra?.id || "").trim(),
      nome: String(regra?.nome || "Arquivo").trim().slice(0, 120),
      descricao: String(regra?.descricao || "").trim().slice(0, 1000),
      variavel: String(regra?.variavel || "").trim(),
      obrigatoria: regra?.obrigatoria === true,
      multiplos: regra?.multiplos === true,
    }))
    .filter(regra => regra.id && /^[a-zA-Z0-9_-]+$/.test(regra.variavel));
}
function localizarRegra(dados, regraArquivoId) {
  const id = String(regraArquivoId || "").trim();
  return regrasConfiguradas(dados).find(regra => regra.id === id) || null;
}
function sanitizarMetadados(valor) {
  return listaAnexos(valor).slice(-10).map(item => ({
    url: String(item.url || "").slice(0, 2000), nome: String(item.nome || "documento").slice(0, 240),
    tipo: String(item.tipo || "application/octet-stream").slice(0, 160), tamanho: Math.max(0, Number(item.tamanho || 0)),
    enviado_em: String(item.enviado_em || new Date().toISOString()).slice(0, 80), privado: true,
    categoria: String(item.categoria || "documento_configurado").slice(0, 120), regra_id: String(item.regra_id || "").slice(0, 120),
  })).filter(item => item.url);
}
function proxyValido(ctx, req) {
  const esperado = String(process.env.WOLF_SIGNATURE_PROXY_SECRET || "");
  const recebido = String(req.headers["x-wolf-signature-proxy"] || "");
  if (esperado.length < 32 || recebido.length !== esperado.length) return false;
  try { return ctx.crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado)); } catch { return false; }
}
function atualizarEstadoFluxoIA(variaveis, noId, nomeValidacao) {
  if (!noId || !nomeValidacao) return;
  const chave = `__fluxo_ia_${noId}`;
  let estado;
  try { estado = typeof variaveis[chave] === "string" ? JSON.parse(variaveis[chave] || "{}") : { ...(variaveis[chave] || {}) }; }
  catch { estado = {}; }
  estado.valores_coletados = { ...(estado.valores_coletados || {}), [nomeValidacao]: "SIM" };
  variaveis[chave] = JSON.stringify(estado);
}


function solicitouReanaliseArquivo(mensagem) {
  const texto = normalizarTexto(mensagem);
  if (!texto) return false;
  const referenciaDocumento = /contracheque|holerite|folha|arquivo|documento|desconto|emprestimo|consignado/.test(texto);
  const pedidoExplicito = /reanalis|refa(?:ca|ça)|analise novamente|analisar novamente|analise de novo|analisar de novo|analisa direito|confira novamente|olhe novamente/.test(texto);
  const questionaCompletude = /olh(?:a|ou).*tod|viu.*tod|conferiu.*tod|faltou.*(?:banco|desconto|emprestimo)/.test(texto);
  const informaBancoOmitido = /(?:tenho|tem|aparece|consta).*\b(?:caixa|santander|bradesco|banco do brasil)\b.*tambem|\b(?:caixa|santander|bradesco|banco do brasil)\b.*(?:tambem|foi esquecido|faltou)/.test(texto);
  return (pedidoExplicito && referenciaDocumento) || questionaCompletude || informaBancoOmitido;
}
function regraEhContracheque(regra) {
  return /contracheque|holerite|folha de pagamento|demonstrativo de pagamento/.test(
    normalizarTexto([regra?.nome, regra?.descricao, regra?.variavel].filter(Boolean).join(" "))
  );
}

function somenteDigitos(valor) { return String(valor || "").replace(/\D/g, ""); }
function nomeCanonico(valor) {
  return normalizarTexto(valor).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}
function regraEhDocumentoIdentidade(regra) {
  return /(?:^|\b)(?:rg|cin|identidade|carteira de identidade)(?:\b|$)/.test(
    normalizarTexto([regra?.nome, regra?.descricao, regra?.variavel].filter(Boolean).join(" "))
  );
}
function ladoEsperadoRegra(regra) {
  const texto = normalizarTexto([regra?.nome, regra?.descricao, regra?.variavel].filter(Boolean).join(" "));
  if (/frente/.test(texto)) return "frente";
  if (/verso/.test(texto)) return "verso";
  return "";
}
function identidadeDaAnalise(analise) {
  const dados = analise?.dadosExtraidos && typeof analise.dadosExtraidos === "object"
    ? analise.dadosExtraidos : {};
  return {
    nome: String(dados.nome || dados.nome_completo || dados.nome_cliente || "").trim(),
    cpf: somenteDigitos(dados.cpf || dados.cpf_cliente),
    rg: somenteDigitos(dados.rg_numero || dados.rg || dados.numero_rg),
  };
}
function identidadesCompativeis(a, b) {
  if (!a || !b) return true;
  if (a.nome && b.nome && nomeCanonico(a.nome) !== nomeCanonico(b.nome)) return false;
  if (a.cpf && b.cpf && a.cpf !== b.cpf) return false;
  if (a.rg && b.rg && a.rg !== b.rg) return false;
  return true;
}
function erroDocumento(codigo, mensagem) {
  const erro = new Error(mensagem);
  erro.codigo = codigo;
  return erro;
}
function chaveIdentidadeRegra(regra) {
  return "__identidade_documento_" + segmentoSeguro(regra?.variavel || regra?.id, "identidade");
}
function validarIdentidadeArquivo(regra, analise, variaveis) {
  if (!regraEhDocumentoIdentidade(regra)) return { identidade: null };
  const ladoEsperado = ladoEsperadoRegra(regra);
  const ladoLido = normalizarTexto(analise?.ladoDocumento || "");
  if (ladoEsperado && ladoLido && ladoLido !== "desconhecido"
    && ladoLido !== ladoEsperado && ladoLido !== "frente_e_verso") {
    throw erroDocumento(
      "LADO_DOCUMENTO_INCORRETO",
      "Esse arquivo parece ser o " + ladoLido + ", mas agora preciso do " + ladoEsperado + " do RG/CIN."
    );
  }

  const identidade = identidadeDaAnalise(analise);
  if (!identidade.nome && !identidade.cpf && !identidade.rg) {
    throw erroDocumento(
      "IDENTIDADE_ILEGIVEL",
      "Não consegui identificar com segurança nome, CPF ou número do RG/CIN nessa imagem. Envie novamente uma foto legível e completa."
    );
  }
  const esperada = {
    nome: String(variaveis?.nome || variaveis?.nome_completo || "").trim(),
    cpf: somenteDigitos(variaveis?.cpf),
    rg: somenteDigitos(variaveis?.rg_numero),
  };
  if (!identidadesCompativeis(identidade, esperada)) {
    throw erroDocumento(
      "IDENTIDADE_INCOMPATIVEL",
      "Os dados desse RG/CIN não correspondem aos dados já informados para o contrato. Confira se enviou o documento da pessoa correta."
    );
  }
  for (const [chave, valor] of Object.entries(variaveis || {})) {
    if (!chave.startsWith("__identidade_documento_") || !valor) continue;
    let outra;
    try { outra = typeof valor === "string" ? JSON.parse(valor) : valor; } catch { outra = null; }
    if (outra && !identidadesCompativeis(identidade, outra)) {
      throw erroDocumento(
        "IDENTIDADE_INCOMPATIVEL",
        "A frente e o verso enviados não pertencem à mesma pessoa. Envie novamente as duas partes do mesmo RG/CIN."
      );
    }
  }
  return { identidade };
}
function atualizarValidacaoRgCompleta(configuracao, variaveis, noId) {
  const regrasRg = regrasConfiguradas(configuracao).filter(regraEhDocumentoIdentidade);
  if (regrasRg.length < 2) return false;
  const completas = regrasRg.every((regra) => variaveis[regra.variavel + "_validado"] === "SIM");
  if (!completas) return false;
  variaveis.rg_validado = "SIM";
  atualizarEstadoFluxoIA(variaveis, noId, "rg_validado");
  return true;
}

module.exports = function registrarFluxoIaMultimidiaBridge(ctx) {
  require("./fluxo-ia-captura-deterministica.js")(ctx);
  const { app, supabase, fs, path, AUDIOS_DIR, crypto } = ctx;
  const executarFluxoBase = ctx.executarFluxo;
  if (typeof executarFluxoBase !== "function") throw new Error("Fluxo IA multimídia: motor principal não carregado");

  let bucketPronto = null;
  async function garantirBucketPrivado() {
    if (bucketPronto) return bucketPronto;
    bucketPronto = (async () => {
      const { data: buckets, error: listError } = await supabase.storage.listBuckets();
      if (listError) throw listError;
      if (!(buckets || []).some(item => item.name === BUCKET_DOCUMENTOS)) {
        const { error } = await supabase.storage.createBucket(BUCKET_DOCUMENTOS, {
          public: false, fileSizeLimit: 25 * 1024 * 1024, allowedMimeTypes: [...new Set(Object.values(MIME_TYPES))],
        });
        if (error && !/already exists|duplicate/i.test(error.message || "")) throw error;
      }
      return true;
    })().catch(error => { bucketPronto = null; throw error; });
    return bucketPronto;
  }

  async function capturarArquivoPrivado({ workspaceId, canalId, numero, sessao, analise, configuracao }) {
    if (!sessao?.id) throw new Error("Sessão ativa não encontrada para vincular o arquivo");
    const regra = localizarRegra(configuracao, analise.regraArquivoId);
    if (!regra) return null;
    const nomeRecebido = path.basename(String(analise.nomeArquivo || ""));
    const extensao = path.extname(nomeRecebido).toLowerCase();
    if (!nomeRecebido || !EXTENSOES_PERMITIDAS.has(extensao)) throw new Error("Formato de arquivo não permitido");
    const origem = path.resolve(path.resolve(AUDIOS_DIR), nomeRecebido);
    if (path.dirname(origem) !== path.resolve(AUDIOS_DIR) || !fs.existsSync(origem)) throw new Error("Arquivo original não encontrado");
    const buffer = fs.readFileSync(origem);
    if (!buffer.length || buffer.length > 25 * 1024 * 1024) throw new Error("Arquivo vazio ou maior que 25 MB");

    await garantirBucketPrivado();
    const workspaceSeguro = segmentoSeguro(workspaceId, "workspace");
    const clienteHash = crypto.createHash("sha256").update(`${workspaceId}:${canalId}:${numero}`).digest("hex").slice(0, 24);
    const variavelSegura = segmentoSeguro(regra.variavel, "arquivo");
    const storagePath = `${workspaceSeguro}/${clienteHash}/arquivos/${variavelSegura}/${Date.now()}-${crypto.randomBytes(8).toString("hex")}${extensao}`;
    const mime = String(analise.mime || mimePorExtensao(extensao));
    const { error: uploadError } = await supabase.storage.from(BUCKET_DOCUMENTOS)
      .upload(storagePath, buffer, { contentType: mime, upsert: false, cacheControl: "3600" });
    if (uploadError) throw uploadError;

    const nomeExibicao = `${variavelSegura}-${Date.now()}${extensao}`;
    const query = new URLSearchParams({ workspaceId: String(workspaceId), path: storagePath, nome: nomeExibicao });
    const meta = {
      url: `/api/documentos-clientes/arquivo?${query.toString()}`, nome: nomeExibicao, tipo: mime, tamanho: buffer.length,
      enviado_em: new Date().toISOString(), privado: true, categoria: regra.nome, regra_id: regra.id,
    };
    const nomeValidacao = `${regra.variavel}_validado`;

    // O upload já aconteceu (não pode repetir). A gravação do estado, porém,
    // precisa ser atômica: duas mídias enviadas em sequência rápida (ex.: RG
    // frente e verso quase juntos) liam o mesmo snapshot de `variaveis` e a
    // que escrevia por último apagava o campo que a outra tinha acabado de
    // gravar (lost update) — RG nunca ficava com as duas flags juntas.
    // Repete leitura+escrita condicionada a `updated_at` até não haver
    // ninguém mais escrevendo por cima no meio do caminho.
    const MAX_TENTATIVAS = 5;
    for (let tentativa = 1; tentativa <= MAX_TENTATIVAS; tentativa++) {
      const { data: atual, error: sessaoError } = await supabase.from("fluxo_sessoes")
        .select("id,no_atual,variaveis,updated_at").eq("id", sessao.id).maybeSingle();
      if (sessaoError) throw sessaoError;
      if (!atual) throw new Error("Sessão do fluxo não encontrada ao salvar o arquivo");

      const variaveis = { ...(atual.variaveis || {}) };
      // Valida a identidade contra o snapshot mais recente (não contra um
      // snapshot antigo capturado antes de outra mídia concorrente gravar).
      const validacaoIdentidade = validarIdentidadeArquivo(regra, analise, variaveis);

      const anteriores = regra.multiplos ? listaAnexos(variaveis[regra.variavel]).slice(-9) : [];
      variaveis[regra.variavel] = JSON.stringify([...anteriores, meta]);
      variaveis[nomeValidacao] = "SIM";
      if (validacaoIdentidade.identidade) {
        variaveis[chaveIdentidadeRegra(regra)] = JSON.stringify(validacaoIdentidade.identidade);
      }
      variaveis.documentos_privados = "SIM";
      atualizarEstadoFluxoIA(variaveis, atual.no_atual || sessao.no_atual, nomeValidacao);
      atualizarValidacaoRgCompleta(configuracao, variaveis, atual.no_atual || sessao.no_atual);

      const { data: linhasAtualizadas, error: updateError } = await supabase.from("fluxo_sessoes")
        .update({ variaveis, updated_at: new Date().toISOString() })
        .eq("id", atual.id)
        .eq("updated_at", atual.updated_at)
        .select("id");
      if (updateError) throw updateError;
      if (linhasAtualizadas && linhasAtualizadas.length) {
        console.log(`[Documentos cliente] ${regra.nome} salvo em ${regra.variavel} para ${workspaceId}/${canalId}/${numero}`);
        return { regra, meta, nomeValidacao };
      }
      // updated_at mudou entre a leitura e a escrita — outra mídia concorrente
      // gravou primeiro. Espera um instante curto e tenta de novo com dado fresco.
      await new Promise((resolve) => setTimeout(resolve, 80 * tentativa));
    }
    throw new Error("Não foi possível salvar o arquivo: sessão sendo atualizada concorrentemente, tente novamente");
  }


  async function recuperarUltimoArquivoParaReanalise({ workspaceId, sessao, configuracao }) {
    const regra = regrasConfiguradas(configuracao).find(regraEhContracheque);
    if (!regra || !sessao?.variaveis) return null;
    const anexos = listaAnexos(sessao.variaveis[regra.variavel]);
    const meta = anexos[anexos.length - 1];
    if (!meta?.url) return null;
    const storagePath = new URL(String(meta.url), "http://wolf.local").searchParams.get("path") || "";
    const workspaceSeguro = segmentoSeguro(workspaceId, "workspace");
    if (!storagePath.startsWith(workspaceSeguro + "/") || storagePath.includes("..")) return null;
    const { data, error } = await supabase.storage.from(BUCKET_DOCUMENTOS).download(storagePath);
    if (error || !data) throw error || new Error("Arquivo privado não encontrado");
    const bytes = Buffer.from(await data.arrayBuffer());
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error("Arquivo privado vazio ou fora do limite");
    const extensao = path.extname(String(meta.nome || storagePath)).toLowerCase();
    if (!EXTENSOES_PERMITIDAS.has(extensao)) throw new Error("Formato privado não permitido");
    const nomeTemporario = "reanalise_" + Date.now() + "_" + crypto.randomBytes(6).toString("hex") + extensao;
    const caminho = path.resolve(path.resolve(AUDIOS_DIR), nomeTemporario);
    fs.writeFileSync(caminho, bytes);
    return { entrada: "[file:" + nomeTemporario + "]", caminho };
  }

  ctx.capturarArquivoPrivado = capturarArquivoPrivado;
  app?.get?.("/documentos-clientes/arquivo", async (req, res) => {
    try {
      if (!proxyValido(ctx, req)) return res.status(401).json({ success: false, error: "Acesso interno não autorizado" });
      const workspaceId = String(req.query.workspaceId || "").trim();
      const storagePath = String(req.query.path || "").trim();
      const nome = path.basename(String(req.query.nome || "documento"));
      const workspaceSeguro = segmentoSeguro(workspaceId, "workspace");
      if (!workspaceId || !storagePath || !storagePath.startsWith(`${workspaceSeguro}/`) || storagePath.includes("..")) {
        return res.status(400).json({ success: false, error: "Documento inválido" });
      }
      const { data, error } = await supabase.storage.from(BUCKET_DOCUMENTOS).download(storagePath);
      if (error || !data) return res.status(404).json({ success: false, error: "Documento não encontrado" });
      const bytes = Buffer.from(await data.arrayBuffer());
      const extensao = path.extname(nome).toLowerCase();
      res.setHeader("Content-Type", data.type || mimePorExtensao(extensao));
      res.setHeader("Content-Disposition", `inline; filename="${segmentoSeguro(path.basename(nome, extensao), "documento")}${extensao}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(bytes);
    } catch (error) {
      console.error("[Documentos cliente] download falhou:", error.message);
      return res.status(500).json({ success: false, error: "Não foi possível abrir o documento" });
    }
  });

  async function executarFluxoComMultimidia(...args) {
    const [workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido] = args;
    const pedidoReanalise = solicitouReanaliseArquivo(mensagemCliente);
    const entradaEhMidia = typeof ctx.ehEntradaMidiaFluxoIA === "function" && ctx.ehEntradaMidiaFluxoIA(mensagemCliente);
    let arquivoReanalise = null;
    if ((!entradaEhMidia && !pedidoReanalise)
      || typeof ctx.analisarMidiaFluxoIA !== "function" || typeof ctx.configuracaoExtensoesFluxoIA !== "function") {
      return executarFluxoBase(...args);
    }
    try {
      const sessaoAntes = typeof ctx.buscarSessaoFluxo === "function" ? await ctx.buscarSessaoFluxo(workspaceId, canalId, numero) : null;
      if (sessaoAntes?.aguardando_input && sessaoAntes?.tipo_input_aguardado === "validar_assinatura") return executarFluxoBase(...args);
      const configuracao = await ctx.configuracaoExtensoesFluxoIA(workspaceId, canalId, numero, fluxoIdPreferido);
      let entradaParaAnalise = mensagemCliente;
      if (pedidoReanalise) {
        arquivoReanalise = await recuperarUltimoArquivoParaReanalise({ workspaceId, sessao: sessaoAntes, configuracao: configuracao?.dados || {} });
        if (!arquivoReanalise) {
          if (typeof fnEnviar === "function") await fnEnviar("Vou refazer a análise, mas preciso que você envie o contracheque novamente porque o arquivo anterior não está mais disponível.");
          return true;
        }
        entradaParaAnalise = arquivoReanalise.entrada;
        console.log("[Fluxo IA multimídia] reanalisando último contracheque privado salvo");
      }
      const analise = await ctx.analisarMidiaFluxoIA(configuracao?.dados || {}, entradaParaAnalise, {
        workspaceId, canalId, numero, fluxoId: configuracao?.fluxo?.id || fluxoIdPreferido || null,
      });
      if (arquivoReanalise?.caminho && fs.existsSync(arquivoReanalise.caminho)) fs.unlinkSync(arquivoReanalise.caminho);
      arquivoReanalise = null;
      if (!analise?.tratado || analise.ignorado) return executarFluxoBase(...args);
      if (analise.erro) {
        if (analise.mensagemCliente && typeof fnEnviar === "function") await fnEnviar(analise.mensagemCliente);
        return true;
      }
      if (analise.regraArquivoId && !pedidoReanalise) {
        let captura;
        try {
          captura = await capturarArquivoPrivado({ workspaceId, canalId, numero, sessao: sessaoAntes, analise, configuracao: configuracao?.dados || {} });
        } catch (error) {
          console.error(`[Documentos cliente] não foi possível preservar o arquivo: ${error.message}`);
          const erroValidacao = [
            "LADO_DOCUMENTO_INCORRETO", "IDENTIDADE_ILEGIVEL", "IDENTIDADE_INCOMPATIVEL",
          ].includes(error.codigo);
          if (typeof fnEnviar === "function") await fnEnviar(erroValidacao
            ? error.message
            : "Recebi o arquivo, mas não consegui armazená-lo com segurança. Por favor, envie novamente para eu continuar.");
          return true;
        }
        if (captura) {
          analise.entrada = [analise.entrada || "", "CAPTURA_SEGURA_ARQUIVO=SIM", `REGRA_ARQUIVO=${captura.regra.id}`,
            `VARIAVEL_ARQUIVO=${captura.regra.variavel}`, `VARIAVEL_VALIDACAO=${captura.nomeValidacao}`,
            `INSTRUCAO AO MOTOR: o arquivo ${captura.regra.nome} foi armazenado com segurança; ${captura.nomeValidacao}=SIM e a coleta pode prosseguir.`
          ].filter(Boolean).join("\n");
        }
      }
      if (!analise.entrada) return executarFluxoBase(...args);
      const argsInterpretados = [...args];
      argsInterpretados[3] = analise.entrada;
      return executarFluxoBase(...argsInterpretados);
    } catch (error) {
      if (arquivoReanalise?.caminho && fs.existsSync(arquivoReanalise.caminho)) { try { fs.unlinkSync(arquivoReanalise.caminho); } catch {} }
      console.error(`[Fluxo IA multimídia] ponte isolada falhou; usando núcleo original: ${error.message}`);
      if (solicitouReanaliseArquivo(mensagemCliente)) {
        if (typeof fnEnviar === "function") await fnEnviar("Não consegui recuperar o arquivo anterior com segurança. Envie o contracheque novamente para eu refazer a análise.");
        return true;
      }
      return executarFluxoBase(...args);
    }
  }

  ctx.executarFluxo = executarFluxoComMultimidia;
  ctx.executarFluxoComMultimidia = executarFluxoComMultimidia;
  console.log("[Fluxo IA multimídia] ponte isolada carregada; arquivos privados configuráveis disponíveis");
  return ctx;
};

module.exports._test = {
  segmentoSeguro, listaAnexos, regrasConfiguradas, localizarRegra, sanitizarMetadados,
  atualizarEstadoFluxoIA, solicitouReanaliseArquivo, regraEhContracheque,
  regraEhDocumentoIdentidade, identidadeDaAnalise, identidadesCompativeis,
  validarIdentidadeArquivo, atualizarValidacaoRgCompleta,
};
