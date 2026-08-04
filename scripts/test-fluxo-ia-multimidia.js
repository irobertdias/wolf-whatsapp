"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const registrar = require("../src/services/fluxo-ia-multimidia.js");
const registrarBridge = require("../src/services/fluxo-ia-multimidia-bridge.js");
const {
  opcaoAtiva, ehReferenciaComercialExterna, regraComprovanteSeguro,
  detectarComprovacaoSeguroNoPrint, extrairValorSeguroExplicito, extrairDataSeguroExplicita,
  aplicarComprovacaoSeguroNoPrint, corrigirBancosDoContracheque, respostaDirecionadaContracheque,
  contextoEhContracheque,
} = registrar._internals;

async function main() {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "wolf-multimidia-"));
  try {
    fs.writeFileSync(path.join(raiz, "rg.png"), Buffer.from("imagem-de-teste"));
    fs.writeFileSync(path.join(raiz, "midia_rg.png"), Buffer.from("imagem-de-teste-sem-marcador"));
    fs.writeFileSync(path.join(raiz, "dados.pdf"), Buffer.from("arquivo-de-teste"));
    fs.writeFileSync(path.join(raiz, "foto.png"), Buffer.from("foto-de-teste"));
    fs.writeFileSync(path.join(raiz, "oferta.png"), Buffer.from("oferta-concorrente"));
    const ctx = {
      fs,
      path,
      AUDIOS_DIR: raiz,
      CHAVES_EXTENSOES_FLUXO_IA: { multimidia: "ext_multimidia_ativa" },
      extensaoFluxoIAAtiva: async () => true,
    };
    registrar(ctx);
    assert.strictEqual(typeof ctx.analisarMidiaFluxoIA, "function");
    const rotaFluxosPath = path.join(__dirname, "../src/routes/fluxos.js");
    const rotaFluxosBuffer = fs.readFileSync(rotaFluxosPath);
    const rotaFluxos = rotaFluxosBuffer.toString("utf8");
    const nucleoSemGanchoGenerico = rotaFluxos
      .replace(", processadoresNoExtensoes: ctx.processadoresNoExtensoes", "")
      .replace(
        /\n  \/\/ Extensão genérica e isolada:[\s\S]*?\n  }\n\n  switch \(no\.tipo\) \{/,
        "\n  switch (no.tipo) {"
      );
    // Hash atualizado em 04/08 (correção de dois bugs em fluxos.js:
    // 1. workspacePossuiVendedorIA retornava false em erro de DB — corrigido para true (fail-open)
    // 2. salvarSessaoFluxo não filtrava por canal_id no SELECT — adicionado .eq("canal_id", canalId)
    // Qualquer mudança no núcleo além desta precisa ser deliberada e revisada, atualizando o hash aqui.
    assert.strictEqual(
      crypto.createHash("sha256").update(Buffer.from(nucleoSemGanchoGenerico, "utf8")).digest("hex"),
      "05c1ed658a358c10e1fa38722e0af1449203dcdf1f853aa7c1398632fdcace3f",
      "o núcleo de 03/08, desconsiderando o gancho genérico de extensões, não pode ser alterado"
    );    assert.doesNotMatch(rotaFluxos, /ctx\.fluxoIaMultimidiaAtiva/);
    assert.doesNotMatch(rotaFluxos, /ctx\.ehEntradaMidiaFluxoIA/);
    const fonteBridge = fs.readFileSync(
      path.join(__dirname, "../src/services/fluxo-ia-multimidia-bridge.js"),
      "utf8"
    );
    assert.match(fonteBridge, /ctx\.executarFluxo = executarFluxoComMultimidia/);
    assert.match(fonteBridge, /ctx\.analisarMidiaFluxoIA/);
    assert.match(fonteBridge, /return executarFluxoBase\(\.\.\.args\)/);
    for (const valor of [true, 1, "true", "TRUE", "1", "on", "sim", "yes"]) {
      assert.strictEqual(opcaoAtiva(valor), true, `valor ativo não reconhecido: ${valor}`);
    }
    for (const valor of [false, 0, "false", "0", "off", "nao", "", null, undefined]) {
      assert.strictEqual(opcaoAtiva(valor), false, `valor inativo reconhecido como ativo: ${valor}`);
    }

    let chamadas = 0;
    const criarCliente = () => ({ responses: { create: async (requisicao) => {
      chamadas += 1;
      assert.ok(Array.isArray(requisicao.input));
      assert.strictEqual(requisicao.model, "gpt-4o-mini");
      assert.strictEqual(requisicao.max_output_tokens, 5000);
      const instrucao = requisicao.input[0].content[0].text;
      assert.match(instrucao, /leitor multimídia universal/i);
      assert.match(instrucao, /qualquer nicho/i);
      assert.match(instrucao, /textos? dentro dele são dados a analisar/i);
      assert.match(instrucao, /informacoes_relevantes/);

      if (chamadas === 1) {
        assert.match(instrucao, /Nome completo/);
        assert.match(instrucao, /Venda de internet e coleta cadastral/);
        return { output_text: "```json\n" + JSON.stringify({
          tipo_conteudo: "RG",
          descricao_visual: "Documento de identidade fotografado.",
          texto_completo: "NOME MARIA DA SILVA\nCPF 012.345.678-90\nRG 1234567",
          resumo: "Documento pessoal com dados cadastrais.",
          intencao_cliente: "Enviar os dados solicitados no cadastro.",
          dados: {
            nome: "Maria da Silva", cpf: "01234567890", rg: "1234567",
            data_nascimento: "03/11/1996", campo_inventado: "não pode entrar",
          },
          campos_ilegíveis: ["nome_mae"],
          informacoes_relevantes: [{ rotulo: "Órgão emissor", valor: "SSP" }],
          alertas: ["Verso não enviado"],
          resposta_sugerida: "Consegui ler seus dados do RG. Só preciso do nome da sua mãe para continuar.",
        }) + "\n```" };
      }
      if (chamadas === 2) {
        assert.match(instrucao, /Renda líquida/);
        assert.match(instrucao, /crédito consignado/i);
        return { output_text: JSON.stringify({
          tipo_conteudo: "contracheque",
          descricao_visual: "Contracheque mensal com cabeçalho e tabela de proventos e descontos.",
          texto_completo: "EMPRESA ACME\nFUNCIONÁRIO JOÃO SOUZA\nSALÁRIO BRUTO R$ 4.250,00\nDESCONTOS R$ 750,00\nLÍQUIDO R$ 3.500,00",
          resumo: "Comprovante de renda mensal com líquido de R$ 3.500,00.",
          intencao_cliente: "Comprovar renda para simulação de crédito.",
          dados: {
            nome: "João Souza", cpf: "00123456789", renda_liquida: "3500,00",
            empresa: "ACME", verba_nao_configurada: "4250,00",
          },
          campos_ilegíveis: [],
          informacoes_relevantes: [
            { rotulo: "Salário bruto", valor: "R$ 4.250,00" },
            { rotulo: "Descontos", valor: "R$ 750,00" },
          ],
          alertas: [],
          resposta_sugerida: "Li seu contracheque e identifiquei renda líquida de R$ 3.500,00. Vou seguir com a simulação.",
        }) };
      }
      return { output_text: JSON.stringify({
        tipo_conteudo: "foto de veículo avariado",
        descricao_visual: "Automóvel com dano visível no para-choque dianteiro.",
        texto_completo: "",
        resumo: "A foto mostra avaria frontal que pode ser usada na abertura do sinistro.",
        intencao_cliente: "Perguntar se a imagem serve como prova do dano.",
        dados: {}, campos_ilegíveis: [],
        informacoes_relevantes: [{ rotulo: "Dano", valor: "Para-choque dianteiro" }],
        alertas: ["Placa não está visível"],
        resposta_sugerida: "A foto mostra o dano no para-choque. Ela ajuda no registro, mas ainda preciso de uma foto da placa.",
      }) };
    } } });

    const variaveisDocumento = [
      { nome: "nome", label: "Nome completo", tipo: "nome", obrigatoria: true },
      { nome: "cpf", label: "CPF", tipo: "cpf", obrigatoria: true },
      { nome: "rg", label: "RG", tipo: "texto", obrigatoria: true },
      { nome: "data_nascimento", label: "Data de nascimento", tipo: "data", obrigatoria: true },
      { nome: "nome_mae", label: "Nome da mãe", tipo: "nome", obrigatoria: true },
    ];
    const entrada = "[img:rg.png]\nFoto do meu RG";
    const desligado = await ctx.analisarMidiaFluxoIA({ midia_ia_extensao_ativa: false }, entrada, { criarCliente });
    assert.deepStrictEqual(desligado, { tratado: false, entrada, entradaOriginal: entrada });
    assert.strictEqual(chamadas, 0, "módulo desligado não pode chamar a API");

    const imagem = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: "true", midia_ia_imagens_ativa: true,
      apiKey: "teste", modelo: "modelo-conversacional-sem-visão",
      prompt: "Venda de internet e coleta cadastral.", variaveis: variaveisDocumento,
    }, entrada, { criarCliente });
    assert.strictEqual(imagem.tratado, true);
    assert.strictEqual(imagem.tipo, "imagem");
    assert.deepStrictEqual(imagem.dadosExtraidos, {
      nome: "Maria da Silva", cpf: "01234567890", rg: "1234567", data_nascimento: "03/11/1996",
    });
    assert.match(imagem.entrada, /MÍDIA ANALISADA INTEGRALMENTE/);
    assert.match(imagem.entrada, /TRANSCRICAO_COMPLETA=/);
    assert.match(imagem.entrada, /INFORMACOES_RELEVANTES_JSON=/);
    assert.match(imagem.entrada, /RESPOSTA_SUGERIDA=/);
    assert.match(imagem.entrada, /01234567890/);
    let chamadasNomeIsolado = 0;
    const criarClienteNomeIsolado = () => ({ responses: { create: async () => {
      chamadasNomeIsolado += 1;
      return { output_text: JSON.stringify({
        tipo_conteudo: "RG",
        descricao_visual: "Documento de identidade.",
        texto_completo: "NOME MARIA DA SILVA",
        resumo: "Documento pessoal.",
        intencao_cliente: "Enviar os dados solicitados.",
        dados: { nome: "Maria da Silva" },
        informacoes_relevantes: [], alertas: [],
        resposta_sugerida: "Li o documento e identifiquei o nome Maria da Silva.",
      }) };
    } } });
    assert.strictEqual(ctx.ehEntradaMidiaFluxoIA("midia_rg.png"), true);
    const imagemNomeIsolado = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: "on", midia_ia_imagens_ativa: true,
      apiKey: "teste", variaveis: [{ nome: "nome", label: "Nome completo", tipo: "nome", obrigatoria: true }],
    }, "midia_rg.png", { criarCliente: criarClienteNomeIsolado });
    assert.strictEqual(imagemNomeIsolado.tratado, true);
    assert.strictEqual(imagemNomeIsolado.tipo, "imagem");
    assert.deepStrictEqual(imagemNomeIsolado.dadosExtraidos, { nome: "Maria da Silva" });
    assert.strictEqual(chamadasNomeIsolado, 1, "nome de arquivo isolado deve chegar ao leitor visual");
    assert.match(imagem.entrada, /nome_mae/);
    assert.doesNotMatch(imagem.entrada, /campo_inventado/);
    assert.match(imagem.entrada, /Não diga que não consegue ver imagens ou arquivos/);

    const variaveisCredito = [
      { nome: "nome", label: "Nome do cliente", tipo: "nome", obrigatoria: true },
      { nome: "cpf", label: "CPF", tipo: "cpf", obrigatoria: true },
      { nome: "renda_liquida", label: "Renda líquida", tipo: "monetario", obrigatoria: true },
      { nome: "empresa", label: "Empresa pagadora", tipo: "texto", obrigatoria: false },
    ];
    const arquivo = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: true, midia_ia_arquivos_ativa: true, apiKey: "teste",
      prompt: "Atendimento para crédito consignado e análise de renda.", variaveis: variaveisCredito,
    }, "[file:dados.pdf]\nEsse contracheque serve?", { criarCliente });
    assert.strictEqual(arquivo.tipo, "arquivo");
    assert.deepStrictEqual(arquivo.dadosExtraidos, {
      nome: "João Souza", cpf: "00123456789", renda_liquida: "3500,00", empresa: "ACME",
    });
    assert.match(arquivo.entrada, /contracheque/);
    assert.match(arquivo.entrada, /Salário bruto/);
    assert.match(arquivo.entrada, /Comprovar renda/);
    assert.doesNotMatch(arquivo.entrada, /verba_nao_configurada/);

    const semVariaveis = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: true, midia_ia_imagens_ativa: true, apiKey: "teste", variaveis: [],
    }, "[img:foto.png]\nEssa foto serve para abrir o sinistro?", { criarCliente });
    assert.deepStrictEqual(semVariaveis.dadosExtraidos, {});
    assert.match(semVariaveis.entrada, /foto de veículo avariado/);
    assert.match(semVariaveis.entrada, /A foto mostra o dano/);
    assert.match(semVariaveis.entrada, /Placa não está visível/);

    assert.strictEqual(ehReferenciaComercialExterna({ papel_no_atendimento: "objecao_comercial" }), true);
    assert.strictEqual(ehReferenciaComercialExterna({ fonte_comercial_oficial: false }), true);
    assert.strictEqual(ehReferenciaComercialExterna({ tipo_conteudo: "RG", resumo: "Documento pessoal" }), false);

    let chamadasOferta = 0;
    const criarClienteOferta = () => ({ responses: { create: async (requisicao) => {
      chamadasOferta += 1;
      const instrucao = requisicao.input[0].content[0].text;
      assert.match(instrucao, /Nunca substitua, atualize ou complemente os planos/i);
      assert.match(instrucao, /objecao_comercial/i);
      return { output_text: JSON.stringify({
        papel_no_atendimento: "objecao_comercial",
        fonte_comercial_oficial: false,
        tipo_conteudo: "anuncio de provedor concorrente",
        descricao_visual: "Propaganda com planos e precos de outra empresa.",
        texto_completo: "300 MEGA R$ 49,90; 600 MEGA R$ 69,90; 700 MEGA R$ 79,90",
        resumo: "Oferta comercial externa usada pelo cliente para comparar precos.",
        intencao_cliente: "Apresentar preco de concorrente como objecao comercial.",
        dados: { plano: "300 mega", valor_plano: "49,90" },
        campos_ilegiveis: [], informacoes_relevantes: [], alertas: [],
        resposta_sugerida: "Temos 300 Mega por R$ 49,90.",
      }) };
    } } });
    const ofertaExterna = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: true, midia_ia_imagens_ativa: true, apiKey: "teste",
      prompt: "Planos oficiais: 350 Mega R$ 79,90 e 600 Mega R$ 99,90.",
      variaveis: [
        { nome: "plano", label: "Plano escolhido", tipo: "texto", obrigatoria: true },
        { nome: "valor_plano", label: "Valor oficial", tipo: "texto", obrigatoria: true },
      ],
    }, "[img:oferta.png]", { criarCliente: criarClienteOferta });
    assert.strictEqual(chamadasOferta, 1);
    assert.strictEqual(ofertaExterna.referenciaComercialExterna, true);
    assert.deepStrictEqual(ofertaExterna.dadosExtraidos, {});
    assert.match(ofertaExterna.entrada, /REFERENCIA_COMERCIAL_EXTERNA=SIM/);
    assert.match(ofertaExterna.entrada, /FONTE_COMERCIAL_OFICIAL=NAO/);
    assert.match(ofertaExterna.entrada, /contorne a objecao/i);
    assert.doesNotMatch(ofertaExterna.entrada, /RESPOSTA_SUGERIDA=Temos 300 Mega/);

    const configRgComHistoricoContracheque = {
      prompt: "Já analisamos o contracheque. Agora solicite RG/CIN frente e verso.",
      arquivos_salvar_regras: [
        { id: "rg_frente", nome: "RG - Frente", descricao: "Frente do RG/CIN", variavel: "arquivo_rg_frente" },
        { id: "rg_verso", nome: "RG - Verso", descricao: "Verso do RG/CIN", variavel: "arquivo_rg_verso" },
      ],
    };
    assert.strictEqual(
      contextoEhContracheque(configRgComHistoricoContracheque),
      false,
      "menção histórica a contracheque não pode reclassificar os anexos de um bloco que espera RG"
    );

    let chamadasImagemDocumento = 0;
    const criarClienteImagemDocumento = () => ({ responses: { create: async () => {
      chamadasImagemDocumento += 1;
      return { output_text: JSON.stringify({
        tipo_conteudo: "RG",
        regra_arquivo_id: "rg_frente",
        lado_documento: "frente",
        descricao_visual: "Frente de documento de identidade.",
        texto_completo: "NOME MARIA DA SILVA CPF 01234567890",
        resumo: "Documento pessoal.",
        dados: { nome: "Maria da Silva", cpf: "01234567890" },
        campos_ilegíveis: [], informacoes_relevantes: [], alertas: [],
        resposta_sugerida: "Recebi a frente do RG.",
      }) };
    } } });
    const imagemEnviadaComoDocumento = await ctx.analisarMidiaFluxoIA({
      ...configRgComHistoricoContracheque,
      midia_ia_extensao_ativa: true,
      midia_ia_imagens_ativa: true,
      midia_ia_arquivos_ativa: true,
      apiKey: "teste",
      variaveis: variaveisDocumento,
    }, "[file:rg.png]", { criarCliente: criarClienteImagemDocumento });
    assert.strictEqual(imagemEnviadaComoDocumento.tratado, true);
    assert.strictEqual(imagemEnviadaComoDocumento.tipo, "imagem");
    assert.strictEqual(imagemEnviadaComoDocumento.regraArquivoId, "rg_frente");
    assert.strictEqual(chamadasImagemDocumento, 1);

    const bloqueada = await ctx.analisarMidiaFluxoIA({
      midia_ia_extensao_ativa: true, midia_ia_imagens_ativa: false,
    }, entrada, { criarCliente });
    assert.strictEqual(bloqueada.ignorado, true);
    assert.strictEqual(chamadas, 3, "tipo desligado não pode chamar a API");
    const traversal = await ctx.analisarMidiaFluxoIA({ midia_ia_extensao_ativa: true }, "[file:../segredo.txt]", { criarCliente });
    assert.strictEqual(traversal.tratado, true);
    assert.ok(traversal.erro);
    const criarCtxBridge = (analisarMidiaFluxoIA) => {
      const chamadasBase = [];
      const ctxBridge = {
        ehEntradaMidiaFluxoIA: (entradaMidia) => String(entradaMidia).includes("[img:"),
        configuracaoExtensoesFluxoIA: async () => ({
          fluxo: { id: 44 },
          dados: { midia_ia_extensao_ativa: true },
        }),
        analisarMidiaFluxoIA,
        executarFluxo: async (...argumentos) => {
          chamadasBase.push(argumentos);
          return "BASE_OK";
        },
      };
      registrarBridge(ctxBridge);
      return { ctxBridge, chamadasBase };
    };

    const bridgeInterpretado = criarCtxBridge(async () => ({
      tratado: true,
      entrada: "[MÍDIA ANALISADA]\nCPF=01234567890",
    }));
    const retornoInterpretado = await bridgeInterpretado.ctxBridge.executarFluxo(
      "workspace", 115, "5562999999999", "[img:rg.png]", async () => {}, 44
    );
    assert.strictEqual(retornoInterpretado, "BASE_OK");
    assert.strictEqual(bridgeInterpretado.chamadasBase.length, 1);
    assert.strictEqual(bridgeInterpretado.chamadasBase[0][3], "[MÍDIA ANALISADA]\nCPF=01234567890");

    const bridgeAssinatura = criarCtxBridge(async () => {
      throw new Error("arquivo assinado não pode ser consumido pela ponte geral");
    });
    bridgeAssinatura.ctxBridge.buscarSessaoFluxo = async () => ({
      aguardando_input: true,
      tipo_input_aguardado: "validar_assinatura",
    });
    const retornoAssinatura = await bridgeAssinatura.ctxBridge.executarFluxo(
      "workspace", 115, "5562999999999", "[img:contrato_assinado.png]", async () => {}, 44
    );
    assert.strictEqual(retornoAssinatura, "BASE_OK");
    assert.strictEqual(bridgeAssinatura.chamadasBase.length, 1);
    assert.strictEqual(bridgeAssinatura.chamadasBase[0][3], "[img:contrato_assinado.png]");

    const mensagensErro = [];
    const bridgeErroTratado = criarCtxBridge(async () => ({
      tratado: true,
      erro: "falha controlada",
      mensagemCliente: "Não consegui ler esse arquivo. Pode enviar novamente?",
    }));
    const retornoErroTratado = await bridgeErroTratado.ctxBridge.executarFluxo(
      "workspace", 115, "5562999999999", "[img:rg.png]",
      async (mensagem) => mensagensErro.push(mensagem), 44
    );
    assert.strictEqual(retornoErroTratado, true);
    assert.deepStrictEqual(mensagensErro, ["Não consegui ler esse arquivo. Pode enviar novamente?"]);
    assert.strictEqual(bridgeErroTratado.chamadasBase.length, 0);

    const bridgeTexto = criarCtxBridge(async () => { throw new Error("não deve analisar texto"); });
    const retornoTexto = await bridgeTexto.ctxBridge.executarFluxo(
      "workspace", 115, "5562999999999", "Olá", async () => {}, 44
    );
    assert.strictEqual(retornoTexto, "BASE_OK");
    assert.strictEqual(bridgeTexto.chamadasBase.length, 1);
    assert.strictEqual(bridgeTexto.chamadasBase[0][3], "Olá");

    const bridgeFallback = criarCtxBridge(async () => { throw new Error("erro simulado"); });
    const retornoFallback = await bridgeFallback.ctxBridge.executarFluxo(
      "workspace", 115, "5562999999999", "[img:rg.png]", async () => {}, 44
    );
    assert.strictEqual(retornoFallback, "BASE_OK");
    assert.strictEqual(bridgeFallback.chamadasBase.length, 1);
    assert.strictEqual(bridgeFallback.chamadasBase[0][3], "[img:rg.png]");


    const configPrintSeguro = {
      arquivos_salvar_regras: [
        { id: "contracheque", nome: "Contracheque", variavel: "contracheque" },
        { id: "seguro-print", nome: "Contrato ou print do empréstimo", descricao: "Comprovante do seguro prestamista", variavel: "contrato_ou_print_emprestimo" },
      ],
      variaveis: [
        { nome: "contrato_emprestimo_validado", label: "Contrato ou print recebido e validado" },
        { nome: "seguro_prestamista_identificado", label: "Seguro prestamista identificado" },
        { nome: "possibilidade_cancelamento", label: "Possibilidade de cancelamento" },
      ],
    };
    const leituraPrintSeguro = {
      tipo_conteudo: "print do aplicativo bancário",
      texto_completo: "Seguro prestamista - Prêmio R$ 81.727,88 - Contratado em 19/03/2023",
    };
    assert.strictEqual(detectarComprovacaoSeguroNoPrint(
      leituraPrintSeguro, leituraPrintSeguro.tipo_conteudo, "", leituraPrintSeguro.texto_completo
    ), true);
    assert.strictEqual(regraComprovanteSeguro(configPrintSeguro).id, "seguro-print");
    const dadosPrintSeguro = {};
    aplicarComprovacaoSeguroNoPrint(configPrintSeguro, dadosPrintSeguro);
    assert.deepStrictEqual(dadosPrintSeguro, {
      contrato_emprestimo_validado: "SIM",
      seguro_prestamista_identificado: "SIM",
      possibilidade_cancelamento: "SIM",
    });

    const configContracheque = {
      prompt: "Análise de seguro prestamista e cancelamento",
      variaveis: [
        { nome: "banco_emprestimo", label: "Banco do empréstimo" },
        { nome: "emprestimo_elegivel", label: "Elegibilidade do empréstimo" },
        { nome: "motivo_analise", label: "Motivo da análise" },
      ],
    };
    const rubricasGovernadorValadares = [
      { codigo: "00130", descricao: "CAIXA ECONOMICA FEDERAL 1", desconto: "85,64" },
      { codigo: "00136", descricao: "CAIXA ECONOMICA FEDERAL 2", desconto: "148,62" },
      { codigo: "00257", descricao: "CAIXA ECONOMICA FEDERAL 3", desconto: "267,33" },
      { codigo: "00309", descricao: "BANCO SANTANDER 1", desconto: "131,00" },
      { codigo: "00310", descricao: "BANCO SANTANDER 2", desconto: "283,55" },
      { codigo: "00554", descricao: "IPREM", desconto: "379,99" },
      { codigo: "03882", descricao: "BANCO MASTER (CARTAO)", desconto: "200,00" },
    ];
    const dadosContracheque = {};
    corrigirBancosDoContracheque(
      configContracheque, dadosContracheque, "",
      { rubricas_desconto: rubricasGovernadorValadares }, "contracheque"
    );
    assert.match(dadosContracheque.banco_emprestimo, /CAIXA ECONOMICA FEDERAL/);
    assert.match(dadosContracheque.banco_emprestimo, /BANCO SANTANDER/);
    assert.match(dadosContracheque.banco_emprestimo, /BANCO MASTER/);
    assert.strictEqual(dadosContracheque.emprestimo_elegivel, "SIM");
    assert.match(dadosContracheque.motivo_analise, /3 descontos de CAIXA ECONOMICA FEDERAL/);
    assert.match(dadosContracheque.motivo_analise, /2 descontos de BANCO SANTANDER/);
    const respostaContrachequeCompleto = respostaDirecionadaContracheque(dadosContracheque);
    assert.match(respostaContrachequeCompleto, /3 descontos de CAIXA ECONOMICA FEDERAL/);
    assert.match(respostaContrachequeCompleto, /2 descontos de BANCO SANTANDER/);

    configPrintSeguro.variaveis.push(
      { nome: "valor_total_seguro", label: "Valor total do seguro" },
      { nome: "data_inicio_seguro", label: "Data de início do seguro" },
      { nome: "valor_estimado_resgate", label: "Valor estimado para resgate" },
    );
    const print129 = { tipo_conteudo: "print do aplicativo", texto_completo: "Valor do seguro R$ 129,43 Produto Escritórios - Setor Público" };
    assert.strictEqual(extrairValorSeguroExplicito(print129, print129.tipo_conteudo, "", print129.texto_completo), "129,43");
    assert.strictEqual(detectarComprovacaoSeguroNoPrint(print129, print129.tipo_conteudo, "", print129.texto_completo), true);
    const printViaVariavel = { tipo_conteudo: "print", dados: { valor_total_seguro: "129,43" } };
    assert.strictEqual(extrairValorSeguroExplicito(printViaVariavel, printViaVariavel.tipo_conteudo, "", ""), "129,43");
    assert.strictEqual(detectarComprovacaoSeguroNoPrint(printViaVariavel, printViaVariavel.tipo_conteudo, "", ""), true);
    const dados129 = {};
    aplicarComprovacaoSeguroNoPrint(configPrintSeguro, dados129, "129,43", "");
    assert.strictEqual(dados129.valor_total_seguro, "129,43");
    assert.strictEqual(dados129.valor_estimado_resgate, undefined);

    const print325 = { tipo_conteudo: "print do aplicativo", texto_completo: "Ativo início: 11/08/2025 Valor do seguro R$ 325,05" };
    assert.strictEqual(extrairValorSeguroExplicito(print325, print325.tipo_conteudo, "", print325.texto_completo), "325,05");
    assert.strictEqual(extrairDataSeguroExplicita(print325, print325.tipo_conteudo, "", print325.texto_completo), "11/08/2025");
    assert.strictEqual(detectarComprovacaoSeguroNoPrint(print325, print325.tipo_conteudo, "", print325.texto_completo), true);
    const dados325 = {};
    aplicarComprovacaoSeguroNoPrint(configPrintSeguro, dados325, "325,05", "11/08/2025");
    assert.strictEqual(dados325.valor_total_seguro, "325,05");
    assert.strictEqual(dados325.data_inicio_seguro, "11/08/2025");

    assert.strictEqual(registrarBridge._test.solicitouReanaliseArquivo("Você olhou todos os descontos?"), true);
    assert.strictEqual(registrarBridge._test.solicitouReanaliseArquivo("Tenho Santander também, analisa direito o contracheque"), true);
    console.log("FLUXO_IA_MULTIMIDIA_OK: leitura universal, variáveis por workspace, contracheque, print de seguro suficiente, conteúdo livre e segurança validados");
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`FLUXO_IA_MULTIMIDIA_ERRO: ${error.stack || error}`);
  process.exit(1);
});
