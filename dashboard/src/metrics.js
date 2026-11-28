'use strict';

// Métricas da VPS lidas do cgroup v2 montado pelo host e de statfs.
// Todas as leituras são injetáveis: o servidor usa fs/ioredis reais, os testes
// usam fixtures. Nenhuma falha de leitura escapa como exceção ou stack.

const fs = require('node:fs/promises');

const CAMINHOS = Object.freeze({
  cpuStat: '/host-cgroup/cpu.stat',
  cpusEffective: '/host-cgroup/cpuset.cpus.effective',
  meminfo: '/proc/meminfo'
});

const INTERVALO_PADRAO_MS = 1000;
const CACHE_PADRAO_MS = 5000;

function lerArquivoPadrao(caminho) {
  return fs.readFile(caminho, 'utf8');
}

function statfsPadrao(caminho) {
  return fs.statfs(caminho);
}

function esperarPadrao(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function numero(valor) {
  if (typeof valor === 'number') return Number.isFinite(valor) ? valor : NaN;
  const texto = String(valor ?? '').trim();
  return /^-?\d+$/.test(texto) ? Number(texto) : NaN;
}

function limitarPercentual(parte, total) {
  if (!Number.isFinite(parte) || !Number.isFinite(total) || total <= 0) return NaN;
  const bruto = Math.min(100, Math.max(0, (parte / total) * 100));
  return Math.round(bruto * 10) / 10;
}

function validarBloco(bloco) {
  return Object.values(bloco).every((valor) => Number.isFinite(valor));
}

function parsearCpuStat(texto) {
  const linha = String(texto ?? '')
    .split(/\r?\n/)
    .map((parte) => parte.trim())
    .find((parte) => /^usage_usec\s+\d+$/.test(parte));
  return linha ? numero(linha.split(/\s+/)[1]) : NaN;
}

function parsearCpusEffective(texto) {
  const limpo = String(texto ?? '').trim();
  if (!limpo) return NaN;

  let total = 0;
  for (const parte of limpo.split(',')) {
    const correspondencia = parte.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!correspondencia) return NaN;
    const inicio = Number(correspondencia[1]);
    const fim = correspondencia[2] === undefined ? inicio : Number(correspondencia[2]);
    if (fim < inicio) return NaN;
    total += fim - inicio + 1;
  }
  return total;
}

function parsearMemoria(meminfoTxt) {
  const linhas = String(meminfoTxt ?? '')
    .split(/\r?\n/)
    .map((parte) => parte.trim());
  const total = linhas.find((parte) => /^MemTotal:\s*\d+\s*kB/.test(parte));
  const disponivel = linhas.find((parte) => /^MemAvailable:\s*\d+\s*kB/.test(parte));
  const totalKb = total ? numero(total.match(/^MemTotal:\s*(\d+)\s*kB/)[1]) : NaN;
  const disponivelKb = disponivel ? numero(disponivel.match(/^MemAvailable:\s*(\d+)\s*kB/)[1]) : NaN;

  if (!Number.isFinite(totalKb) || !Number.isFinite(disponivelKb) || totalKb <= 0 || disponivelKb > totalKb) {
    return { usada_bytes: NaN, total_bytes: NaN, percentual: NaN };
  }

  const total_bytes = totalKb * 1024;
  const usada_bytes = (totalKb - disponivelKb) * 1024;
  return {
    usada_bytes,
    total_bytes,
    percentual: limitarPercentual(usada_bytes, total_bytes)
  };
}

function parsearDisco(statfs) {
  const dados = statfs || {};
  const blocks = numero(dados.blocks);
  const bfree = numero(dados.bfree);
  const bavail = numero(dados.bavail);
  const bsize = numero(dados.bsize);

  const usado_bytes = (blocks - bfree) * bsize;
  const total_bytes = blocks * bsize;
  // df: Use% ignora blocos reservados, usando (blocks - bfree + bavail).
  const utilizavel = (blocks - bfree + bavail) * bsize;

  return {
    usado_bytes,
    total_bytes,
    percentual: limitarPercentual(usado_bytes, utilizavel)
  };
}

function calcularPercentualCpu(antes, depois, intervaloMs, nucleos) {
  if (!Number.isFinite(intervaloMs) || !Number.isFinite(nucleos) || intervaloMs <= 0 || nucleos <= 0) {
    return NaN;
  }
  const deltaUs = Math.max(0, numero(depois) - numero(antes));
  return limitarPercentual(deltaUs, intervaloMs * 1000 * nucleos);
}

async function coletarMetricas(opcoes = {}) {
  const {
    lerArquivo = lerArquivoPadrao,
    statfs = statfsPadrao,
    esperar = esperarPadrao,
    agora = () => new Date(),
    intervaloMs = INTERVALO_PADRAO_MS,
    caminhoDisco = process.env.METRICS_DISK_PATH || '/'
  } = opcoes;

  let coletado_em;
  try {
    coletado_em = new Date(agora()).toISOString();
  } catch {
    coletado_em = new Date().toISOString();
  }

  const indisponivel = (motivo) => ({
    coletado_em,
    cpu: null,
    memoria: null,
    disco: null,
    fonte: 'indisponivel',
    motivo
  });

  let textos;
  try {
    textos = await Promise.all([
      lerArquivo(CAMINHOS.cpuStat),
      lerArquivo(CAMINHOS.cpusEffective),
      lerArquivo(CAMINHOS.meminfo)
    ]);
  } catch {
    return indisponivel('cgroup_ausente');
  }

  try {
    const nucleos = parsearCpusEffective(textos[1]);
    const memoria = parsearMemoria(textos[2]);
    if (!Number.isFinite(nucleos) || nucleos <= 0 || !validarBloco(memoria)) {
      return indisponivel('dados_invalidos');
    }

    await esperar(intervaloMs);
    const depoisTxt = await lerArquivo(CAMINHOS.cpuStat);
    const percentualCpu = calcularPercentualCpu(
      parsearCpuStat(textos[0]),
      parsearCpuStat(depoisTxt),
      intervaloMs,
      nucleos
    );
    if (!Number.isFinite(percentualCpu)) return indisponivel('dados_invalidos');

    let disco;
    try {
      disco = parsearDisco(await statfs(caminhoDisco));
    } catch {
      return indisponivel('disco_indisponivel');
    }
    if (!validarBloco(disco) || disco.total_bytes <= 0) {
      return indisponivel('disco_indisponivel');
    }

    return {
      coletado_em,
      cpu: { percentual: percentualCpu, nucleos },
      memoria,
      disco,
      fonte: 'cgroup-v2-host'
    };
  } catch {
    return indisponivel('dados_invalidos');
  }
}

function criarCacheMetricas(coletor, opcoes = {}) {
  const ttlMs = opcoes.ttlMs ?? CACHE_PADRAO_MS;
  const agora = opcoes.agora ?? Date.now;

  let entrada = null;

  function fallback(agoraMs) {
    return {
      coletado_em: new Date(agoraMs).toISOString(),
      cpu: null,
      memoria: null,
      disco: null,
      fonte: 'indisponivel',
      motivo: 'coleta_falhou'
    };
  }

  return {
    obter() {
      const agoraMs = agora();
      if (entrada && agoraMs < entrada.expiraEm) return entrada.promise;

      let promise;
      try {
        promise = Promise.resolve(coletor()).catch(() => fallback(agoraMs));
      } catch {
        promise = Promise.resolve(fallback(agoraMs));
      }
      entrada = { promise, expiraEm: agoraMs + ttlMs };
      return promise;
    }
  };
}

module.exports = {
  parsearCpuStat,
  parsearCpusEffective,
  parsearMemoria,
  parsearDisco,
  calcularPercentualCpu,
  coletarMetricas,
  criarCacheMetricas
};
