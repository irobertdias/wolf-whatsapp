"use strict";

function todosOsCamposObrigatoriosValidos(campos, estado, variaveis, validarValor) {
  const valoresColetados = estado?.valores_coletados || {};

  return (Array.isArray(campos) ? campos : [])
    .filter((campo) => campo?.obrigatoria === true)
    .every((campo) => {
      const valor = Object.prototype.hasOwnProperty.call(valoresColetados, campo.nome)
        ? valoresColetados[campo.nome]
        : variaveis?.[campo.nome];

      return validarValor(campo.tipo, valor);
    });
}

function deveLiberarConfirmacaoFluxoIA({
  entrada,
  estado,
  campos,
  variaveis,
  validarValor,
  clienteConfirmou,
}) {
  if (typeof clienteConfirmou !== "function" || !clienteConfirmou(entrada)) return false;
  if (typeof validarValor !== "function") return false;
  if (!todosOsCamposObrigatoriosValidos(campos, estado, variaveis, validarValor)) return false;

  // `confirmacao_pendente` e persistida junto com a sessao. O ultimo fallback
  // recupera sessoes antigas que perderam a flag volatil, mas ja possuem todos
  // os campos obrigatorios validados e receberam uma confirmacao explicita.
  return estado?.aguardando_confirmacao === true
    || estado?.confirmacao_pendente === true
    || Boolean(estado?.resumo_confirmacao_id)
    || Object.keys(estado?.valores_coletados || {}).length > 0;
}

module.exports = {
  deveLiberarConfirmacaoFluxoIA,
  todosOsCamposObrigatoriosValidos,
};
