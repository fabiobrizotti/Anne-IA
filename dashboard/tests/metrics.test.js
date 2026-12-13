'use strict';

// Contrato das métricas da VPS: parsers cgroup-v2, fallback sem stack e guard
// admin-only. As leituras de arquivo/statfs e o relógio são injetados para que
// o test rode sem container e sem depender de filesystem do host.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  parsearCpuStat,
  parsearCpusEffective,
  parsearMemoria,
  parsearDisco,
  calcularPercentualCpu,
  coletarMetricas,
  criarCacheMetricas
} = require('../src/metrics');
const { isAdmin, requireAdmin } = require('../src/guards');

const CAMINHOS = [
  '/host-cgroup/cpu.stat',
  '/host-cgroup/cpuset.cpus.effective',
  '/proc/meminfo'
];

const MEMINFO = 'MemTotal:       8388608 kB\nMemFree:         1048576 kB\nMemAvailable:    6291456 kB\n';

function respostaFalsa() {
  return {
    statusCode: null,
    corpo: undefined,
    status(codigo) {
      this.statusCode = codigo;
      return this;
    },
    json(corpo) {
      this.corpo = corpo;
      return this;
    }
  };
}

test('(a) parsearCpuStat lê usage_usec mesmo com outras linhas no cpu.stat', () => {
  const texto = 'usage_usec 123456\nuser_usec 90000\nsystem_usec 33456\nnr_periods 10\n';
  assert.equal(parsearCpuStat(texto), 123456);
});

test('(b) parsearCpusEffective conta intervalos e números isolados', () => {
  const casos = [
    { texto: '0-3\n', esperado: 4 },
    { texto: '0,2-3\n', esperado: 3 },
    { texto: '2\n', esperado: 1 }
  ];
  for (const caso of casos) {
    assert.equal(parsearCpusEffective(caso.texto), caso.esperado, `entrada: ${caso.texto.trim()}`);
  }
});

test('(c) parsearMemoria usa MemTotal - MemAvailable do /proc/meminfo', () => {
  assert.deepEqual(parsearMemoria(MEMINFO), {
    usada_bytes: 2147483648,
    total_bytes: 8589934592,
    percentual: 25
  });
  assert.equal(parsearMemoria('MemTotal: 1000 kB\nMemAvailable: 1000 kB\n').percentual, 0);
});

test('(d) parsearMemoria devolve NaN quando MemAvailable falta ou excede MemTotal', () => {
  for (const texto of [
    'MemTotal: 1000 kB\n',
    'MemTotal: 1000 kB\nMemAvailable: 2000 kB\n',
    'MemTotal: x kB\nMemAvailable: 250 kB\n'
  ]) {
    const resultado = parsearMemoria(texto);
    for (const valor of Object.values(resultado)) assert.ok(Number.isNaN(valor), `entrada: ${texto.trim()}`);
  }
});

test('(e) parsearDisco usa blocks*bsize como total e bavail no percentual', () => {
  const statfs = {
    blocks: 100,
    bfree: 20,
    bavail: 15,
    bsize: 4096,
    frsize: 4096,
    files: 200,
    ffree: 180,
    favail: 175,
    namemax: 255
  };
  const resultado = parsearDisco(statfs);
  assert.equal(resultado.usado_bytes, 327680);
  assert.equal(resultado.total_bytes, 409600);
  // (blocks - bfree) / ((blocks - bfree) + bavail) = 80 / 95 = 84,2%
  assert.equal(resultado.percentual, 84.2);
});

test('(f) calcularPercentualCpu calcula delta por núcleo e clamp 0-100', () => {
  const casos = [
    { antes: 1000000, depois: 1500000, ms: 1000, nucleos: 4, esperado: 12.5 },
    { antes: 1500000, depois: 1000000, ms: 1000, nucleos: 4, esperado: 0 },
    { antes: 0, depois: 100000000, ms: 10, nucleos: 1, esperado: 100 }
  ];
  for (const caso of casos) {
    assert.equal(calcularPercentualCpu(caso.antes, caso.depois, caso.ms, caso.nucleos), caso.esperado);
  }
});

test('(g) coletarMetricas com leituras injetadas devolve cgroup-v2-host', async () => {
  const caminhosLidos = [];
  const intervalos = [];
  let leiturasCpu = 0;
  const leituras = {
    lerArquivo: async (caminho) => {
      caminhosLidos.push(caminho);
      if (caminho === '/host-cgroup/cpu.stat') {
        leiturasCpu += 1;
        return `usage_usec ${leiturasCpu === 1 ? 1000000 : 1500000}\nuser_usec 1\nsystem_usec 2\n`;
      }
      if (caminho === '/host-cgroup/cpuset.cpus.effective') return '0-3\n';
      if (caminho === '/proc/meminfo') return MEMINFO;
      throw new Error(`caminho inesperado: ${caminho}`);
    },
    statfs: async () => ({ blocks: 100, bfree: 20, bavail: 15, bsize: 4096 }),
    esperar: async (ms) => { intervalos.push(ms); },
    agora: () => new Date('2026-11-28T12:34:56.000Z')
  };

  const metricas = await coletarMetricas(leituras);

  assert.equal(metricas.fonte, 'cgroup-v2-host');
  assert.equal(metricas.coletado_em, '2026-11-28T12:34:56.000Z');
  assert.equal(metricas.cpu.percentual, 12.5);
  assert.equal(metricas.cpu.nucleos, 4);
  assert.deepEqual(metricas.memoria, {
    usada_bytes: 2147483648,
    total_bytes: 8589934592,
    percentual: 25
  });
  assert.equal(metricas.disco.total_bytes, 409600);
  for (const caminho of CAMINHOS) {
    assert.ok(caminhosLidos.includes(caminho), `deve ler ${caminho}`);
  }
  for (const removido of [
    '/host-cgroup/memory.current',
    '/host-cgroup/memory.max',
    '/host-cgroup/cpu.max'
  ]) {
    assert.equal(caminhosLidos.includes(removido), false, `nao deve ler ${removido}`);
  }
  assert.equal(caminhosLidos.some((caminho) => caminho.includes('docker.sock')), false);

  const invalidas = await coletarMetricas({
    ...leituras,
    lerArquivo: async (caminho) => (
      caminho === '/proc/meminfo'
        ? 'MemTotal: 1000 kB\nMemAvailable: 2000 kB\n'
        : leituras.lerArquivo(caminho)
    )
  });
  assert.equal(invalidas.fonte, 'indisponivel');
  assert.equal(invalidas.motivo, 'dados_invalidos');
  assert.deepEqual(intervalos, [1000]);
});

test('(h) coletarMetricas sem cgroup devolve indisponivel sem stack nem detalhe de erro', async () => {
  const metricas = await coletarMetricas({
    lerArquivo: async () => {
      throw new Error('caminho_secreto_nao_deve_vazar');
    },
    statfs: async () => ({ blocks: 1, bfree: 0, bavail: 0, bsize: 4096 }),
    esperar: async () => {},
    agora: () => new Date('2026-11-28T12:34:56.000Z')
  });

  assert.equal(metricas.fonte, 'indisponivel');
  assert.equal(metricas.motivo, 'cgroup_ausente');
  assert.equal(metricas.cpu, null);
  assert.equal(metricas.memoria, null);
  assert.equal(metricas.disco, null);
  const serializado = JSON.stringify(metricas);
  assert.equal(serializado.includes('caminho_secreto_nao_deve_vazar'), false);
  assert.equal(/at\s+\w+|Error:/.test(serializado), false);
});

test('(i) coletarMetricas com statfs falhando devolve motivo curto sem stack', async () => {
  const metricas = await coletarMetricas({
    lerArquivo: async (caminho) => {
      if (caminho === '/host-cgroup/cpu.stat') return 'usage_usec 1000000\n';
      if (caminho === '/host-cgroup/cpuset.cpus.effective') return '0-3\n';
      if (caminho === '/proc/meminfo') return MEMINFO;
      throw new Error('caminho inesperado');
    },
    statfs: async () => { throw new Error('detalhe_do_ambiente_nao_deve_vazar'); },
    esperar: async () => {},
    agora: () => new Date('2026-11-28T12:34:56.000Z')
  });

  assert.equal(metricas.fonte, 'indisponivel');
  assert.equal(metricas.motivo, 'disco_indisponivel');
  const serializado = JSON.stringify(metricas);
  assert.equal(serializado.includes('detalhe_do_ambiente_nao_deve_vazar'), false);
});

test('(j) cache de metricas compartilha promise em voo e expira em 5s', async () => {
  let agoraMs = 1000;
  let chamadas = 0;
  let resolver;
  const coletor = () => {
    chamadas += 1;
    return new Promise((resolve) => { resolver = resolve; });
  };
  const cache = criarCacheMetricas(coletor, { ttlMs: 5000, agora: () => agoraMs });

  const primeira = cache.obter();
  const segunda = cache.obter();
  assert.equal(primeira, segunda);
  assert.equal(chamadas, 1);

  resolver({ fonte: 'cgroup-v2-host' });
  await primeira;
  agoraMs = 5999;
  assert.equal(cache.obter(), primeira);
  assert.equal(chamadas, 1);

  agoraMs = 6000;
  const terceira = cache.obter();
  assert.notEqual(terceira, primeira);
  assert.equal(chamadas, 2);
  resolver({ fonte: 'cgroup-v2-host' });
  await terceira;
});

test('(k) isAdmin so aceita role admin', () => {
  assert.equal(isAdmin({ user: { role: 'admin' } }), true);
  for (const req of [
    { user: { role: 'operador' } },
    { user: { role: 'visualizador' } },
    { user: { role: 'servico' } },
    {}
  ]) {
    assert.equal(isAdmin(req), false);
  }
});

test('(l) requireAdmin deixa admin passar e bloqueia operador/visualizador/servico/anonimo', () => {
  let proximos = 0;
  const res = respostaFalsa();
  requireAdmin({ user: { role: 'admin' } }, res, () => { proximos += 1; });
  assert.equal(proximos, 1);
  assert.equal(res.statusCode, null);
  assert.equal(res.corpo, undefined);

  for (const req of [
    { user: { role: 'operador' } },
    { user: { role: 'visualizador' } },
    { user: { role: 'servico' } },
    {}
  ]) {
    const bloqueio = respostaFalsa();
    requireAdmin(req, bloqueio, () => { proximos += 1; });
    assert.equal(bloqueio.statusCode, 403);
    assert.deepEqual(bloqueio.corpo, { success: false, error: 'Apenas administradores' });
  }
  assert.equal(proximos, 1, 'nenhum não-admin pode chegar ao handler');
});
