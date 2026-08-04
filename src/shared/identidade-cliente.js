"use strict";

/**
 * Identidade única de cliente para todo o motor.
 *
 * WhatsApp/Meta, banco e frontend podem representar o mesmo número como:
 *   +5562999999999, 5562999999999 ou 62999999999.
 * Estas funções centralizam a comparação sem colocar regra de negócio,
 * prompt ou nicho dentro do backend.
 */
module.exports = function registrarIdentidadeCliente(ctx) {
  function somenteDigitos(valor) {
    return String(valor ?? "").replace(/\D/g, "");
  }

  function normalizarNumeroCliente(valor) {
    const digitos = somenteDigitos(valor);
    if (!digitos) return "";

    if (digitos.startsWith("55") && (digitos.length === 12 || digitos.length === 13)) {
      return digitos;
    }

    if (digitos.length === 10 || digitos.length === 11) {
      return `55${digitos}`;
    }

    return digitos;
  }

  function variantesNumeroCliente(valor) {
    const original = String(valor ?? "").trim();
    const digitos = somenteDigitos(original);
    const canonico = normalizarNumeroCliente(original);
    const variantes = new Set();

    if (original) variantes.add(original);
    if (digitos) {
      variantes.add(digitos);
      variantes.add(`+${digitos}`);
    }
    if (canonico) {
      variantes.add(canonico);
      variantes.add(`+${canonico}`);
    }

    if (canonico.startsWith("55") && (canonico.length === 12 || canonico.length === 13)) {
      const local = canonico.slice(2);
      variantes.add(local);
      variantes.add(`+${local}`);
    }

    return [...variantes].filter(Boolean);
  }

  function chaveCliente(workspaceId, canalId, numero) {
    return [
      String(workspaceId ?? "").trim(),
      String(canalId ?? "sem-canal").trim(),
      normalizarNumeroCliente(numero),
    ].join(":");
  }

  function escolherSessaoCliente(sessoes, canalId) {
    const lista = Array.isArray(sessoes) ? sessoes.filter(Boolean) : [];
    if (!lista.length) return null;

    const canalTexto = String(canalId ?? "");
    const pontuar = sessao => {
      let pontos = 0;
      if (String(sessao.canal_id ?? "") === canalTexto) pontos += 100;
      else if (sessao.canal_id === null || sessao.canal_id === undefined) pontos += 50;
      if (sessao.status === "ativo") pontos += 20;
      if (sessao.aguardando_input && sessao.no_atual) pontos += 10;
      return pontos;
    };

    return [...lista].sort((a, b) => {
      const diferenca = pontuar(b) - pontuar(a);
      if (diferenca) return diferenca;
      return new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime();
    })[0];
  }

  Object.assign(ctx, {
    somenteDigitos,
    normalizarNumeroCliente,
    variantesNumeroCliente,
    chaveCliente,
    escolherSessaoCliente,
  });

  return ctx;
};

