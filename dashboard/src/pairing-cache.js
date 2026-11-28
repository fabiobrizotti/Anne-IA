'use strict';

// Cache em memória dos códigos de pareamento por instância.
// Single-flight: requisições paralelas compartilham a mesma promessa, então a
// Evolution é chamada uma única vez e o mesmo código é devolvido até expirar.
// Limites: no máximo MAX_ENTRADAS entradas, chaves cortadas em CHAVE_MAX.
// Sem disco, sem dependências e sem persistência entre restarts.

const TTL_PADRAO_MS = 60000;
const MAX_ENTRADAS = 200;
const CHAVE_MAX = 100;
const INTERVALO_VARREDURA_MS = 30000;

const valores = new Map(); // chave normalizada -> { code, expiresAt, validade_ms }
const emVoo = new Map(); // chave -> Promise<{ code, expiresAt, validade_ms }>

function normalizarChave(instanceId) {
  return String(instanceId || '').slice(0, CHAVE_MAX);
}

// Varredura de expirados: roda em toda leitura e no intervalo periódico.
function varrer(agora) {
  for (const [chave, entrada] of valores) {
    if (entrada.expiresAt <= agora) valores.delete(chave);
  }
}

function guardarCodigo(instanceId, code, ttlMs = TTL_PADRAO_MS, agora = Date.now()) {
  const chave = normalizarChave(instanceId);
  const entrada = { code, expiresAt: agora + ttlMs, validade_ms: ttlMs };
  valores.set(chave, entrada);

  if (valores.size > MAX_ENTRADAS) {
    let maisAntiga = null;
    let menorExpira = Infinity;
    for (const [chaveCandidata, entradaCandidata] of valores) {
      if (entradaCandidata.expiresAt < menorExpira) {
        menorExpira = entradaCandidata.expiresAt;
        maisAntiga = chaveCandidata;
      }
    }
    valores.delete(maisAntiga);
  }

  return { ...entrada };
}

function lerCodigo(instanceId, agora = Date.now()) {
  const chave = normalizarChave(instanceId);
  varrer(agora);
  const entrada = valores.get(chave);
  if (!entrada || entrada.expiresAt <= agora) return null;
  return {
    code: entrada.code,
    expiresAt: entrada.expiresAt,
    validade_ms: Math.max(0, entrada.expiresAt - agora)
  };
}

function limparCodigo(instanceId) {
  valores.delete(normalizarChave(instanceId));
}

async function obterOuCriarCodigo(instanceId, fn, ttlMs = TTL_PADRAO_MS, agora = Date.now()) {
  const hit = lerCodigo(instanceId, agora);
  if (hit) return hit;

  const chave = normalizarChave(instanceId);
  const emVooExistente = emVoo.get(chave);
  if (emVooExistente) return emVooExistente;

  const promessa = (async () => {
    try {
      const code = await fn();
      if (code === null || code === undefined || code === '') {
        return { code: null, expiresAt: null, validade_ms: 0 };
      }
      return guardarCodigo(chave, code, ttlMs, agora);
    } finally {
      emVoo.delete(chave);
    }
  })();

  emVoo.set(chave, promessa);
  return promessa;
}

// Limpeza periódica de entradas expiradas; unref() para não segurar o processo.
setInterval(() => varrer(Date.now()), INTERVALO_VARREDURA_MS).unref();

module.exports = { guardarCodigo, lerCodigo, limparCodigo, obterOuCriarCodigo };
