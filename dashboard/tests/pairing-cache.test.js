'use strict';

// Contrato do cache de pareamento (single-flight, TTL e limites) + verificação
// estática do wiring nos handlers de /connect, /status e /restart.
// As integrações em connect.test.js pulam sem TEST_DATABASE_URL; estas
// asserções rodam em qualquer ambiente e travam o comportamento no servidor.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cache = require('../src/pairing-cache');

test('(a) leitura de chave nunca gravada devolve null', () => {
  assert.equal(cache.lerCodigo('inst-nunca-existiu', 1000), null);
});

test('(b) guardarCodigo calcula expiresAt = agora + ttl', () => {
  const guardado = cache.guardarCodigo('inst-b', 'ABCD1234', 60000, 1000);
  assert.equal(guardado.expiresAt, 61000);
});

test('(c) código vale até 60999 e expira em 61000', () => {
  cache.guardarCodigo('inst-c', 'ABCD1234', 60000, 1000);
  const hit = cache.lerCodigo('inst-c', 60999);
  assert.equal(hit.code, 'ABCD1234');
  assert.equal(cache.lerCodigo('inst-c', 61000), null);
});

test('(d) validade_ms é 60000 no armazenamento e nunca negativo na leitura', () => {
  const guardado = cache.guardarCodigo('inst-d', 'VALID001', 60000, 1000);
  assert.equal(guardado.validade_ms, 60000);
  const lido = cache.lerCodigo('inst-d', 1000);
  assert.equal(lido.validade_ms, 60000);
  const tarde = cache.lerCodigo('inst-d', 70000); // expiresAt é 61000
  assert.ok(tarde === null || tarde.validade_ms >= 0, 'validade_ms nunca deve ser negativo na leitura');
});

test('(e) duas instâncias não se sobrescrevem', () => {
  cache.guardarCodigo('inst-e1', 'PRIMEIR', 60000, 1000);
  cache.guardarCodigo('inst-e2', 'SEGUNDO', 60000, 1000);
  assert.equal(cache.lerCodigo('inst-e1', 1000).code, 'PRIMEIR');
  assert.equal(cache.lerCodigo('inst-e2', 1000).code, 'SEGUNDO');
  cache.limparCodigo('inst-e1');
  cache.limparCodigo('inst-e2');
});

test('(f) limparCodigo remove a entrada', () => {
  cache.guardarCodigo('inst-f', 'LIMPA99', 60000, 1000);
  assert.equal(cache.lerCodigo('inst-f', 1000).code, 'LIMPA99');
  cache.limparCodigo('inst-f');
  assert.equal(cache.lerCodigo('inst-f', 1000), null);
});

test('(g) duas chamadas paralelas a obterOuCriarCodigo executam fn uma vez', async () => {
  let chamadas = 0;
  const fn = async () => {
    chamadas += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return 'VOO12345';
  };
  const [primeiro, segundo] = await Promise.all([
    cache.obterOuCriarCodigo('inst-g', fn),
    cache.obterOuCriarCodigo('inst-g', fn)
  ]);
  assert.equal(chamadas, 1, `fn deveria executar uma única vez, executou ${chamadas}`);
  assert.deepEqual(primeiro, segundo);
  assert.equal(primeiro.code, 'VOO12345');
  cache.limparCodigo('inst-g');
});

test('(h) a 201ª entrada remove a mais antiga', () => {
  // Varre resíduos de tempos artificiais dos testes anteriores para que o
  // limite seja exercitado com o mapa partindo de vazio.
  cache.lerCodigo('varredura-geral', Date.now());

  for (let i = 1; i <= 201; i += 1) {
    cache.guardarCodigo(`inst-h-${i}`, `CODIGO${i}`, 60000, i);
  }
  assert.equal(cache.lerCodigo('inst-h-1', 1000), null, 'a entrada mais antiga (inst-h-1) deve ter sido removida');
  assert.equal(cache.lerCodigo('inst-h-2', 1000).code, 'CODIGO2');
  assert.equal(cache.lerCodigo('inst-h-201', 1000).code, 'CODIGO201');

  for (let i = 1; i <= 201; i += 1) {
    cache.limparCodigo(`inst-h-${i}`);
  }
});

test('(i) chave com 300 caracteres é normalizada para no máximo 100', () => {
  const base100 = 'k'.repeat(100);
  const chaveA = base100 + 'A'.repeat(200); // 300 chars, idêntica a B nos 100 primeiros
  const chaveB = base100 + 'B'.repeat(200); // 300 chars
  const chaveC = 'k'.repeat(99) + 'C' + 'k'.repeat(200); // difere de A na posição 100

  cache.guardarCodigo(chaveA, 'UM', 60000, 1000);
  assert.equal(cache.lerCodigo(chaveA, 1000).code, 'UM');

  cache.guardarCodigo(chaveC, 'TRES', 60000, 1000);
  assert.equal(cache.lerCodigo(chaveC, 1000).code, 'TRES', 'o caractere na posição 100 deve ser preservado');

  cache.guardarCodigo(chaveB, 'DOIS', 60000, 1000);
  assert.equal(
    cache.lerCodigo(chaveA, 1000).code,
    'DOIS',
    'chaves iguais nos 100 primeiros caracteres devem colidir (truncamento em 100)'
  );

  cache.limparCodigo(chaveA);
  cache.limparCodigo(chaveC);
});

// ---------------------------------------------------------------------------
// Wiring estático dos handlers (server.js): as integrações pulam sem
// TEST_DATABASE_URL, então o contrato do servidor é travado aqui.
// ---------------------------------------------------------------------------

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');

// Fatia o handler entre marcadores de rota: resiliente a reflow de linhas.
function trechoDaRota(inicio, fim) {
  const i = src.indexOf(inicio);
  assert.ok(i >= 0, `marcador de rota ausente: ${inicio}`);
  const f = src.indexOf(fim, i + inicio.length);
  assert.ok(f > i, `marcador final de rota ausente: ${fim}`);
  return src.slice(i, f);
}

const connect = trechoDaRota(
  "app.all('/api/v1/instances/:id/connect'",
  "app.get('/api/v1/instances/:id/status'"
);
const status = trechoDaRota(
  "app.get('/api/v1/instances/:id/status'",
  "app.get('/api/v1/instances/:id/settings'"
);
const restart = trechoDaRota(
  "app.post('/api/v1/instances/:id/restart'",
  "app.delete('/api/v1/instances/:id'"
);

test('wiring: /connect usa obterOuCriarCodigo depois da validação do número', () => {
  const iObter = connect.indexOf('obterOuCriarCodigo(');
  assert.ok(iObter > 0, 'o handler de /connect deve usar obterOuCriarCodigo (single-flight)');
  assert.ok(
    iObter > connect.indexOf('normalizePhoneNumber('),
    'obterOuCriarCodigo deve vir depois da validação do número (ramo de pareamento)'
  );
});

test('wiring: /connect faz exatamente uma chamada com ?number e consulta connectionState sem number', () => {
  const comNumber = connect.match(/\?number=/g) || [];
  assert.equal(comNumber.length, 1, 'apenas a chamada inicial de pareamento pode carregar ?number');
  assert.ok(
    connect.includes('/instance/connectionState/'),
    'o fluxo de pareamento deve consultar /instance/connectionState/:id'
  );
});

test('wiring: /connect responde com pairingCode, expiresAt e validade_ms', () => {
  assert.match(connect, /pairingCode/);
  assert.match(connect, /expiresAt/);
  assert.match(connect, /validade_ms/);
});

test('wiring: canAccessInstance precede qualquer chamada em /connect', () => {
  const iAcesso = connect.indexOf('canAccessInstance(req, id)');
  assert.ok(iAcesso >= 0, '/connect deve manter o guard canAccessInstance');
  assert.ok(iAcesso < connect.indexOf('obterOuCriarCodigo('), 'o guard deve vir antes do single-flight');
  assert.ok(iAcesso < connect.indexOf('evolutionFetch('), 'o guard deve vir antes de qualquer chamada à Evolution');
});

test('wiring: /status limpa o cache quando o estado é open', () => {
  assert.match(
    status,
    /if\s*\(\s*state\s*===\s*['"]open['"]\s*\)\s*\{?\s*limparCodigo\(/
  );
});

test('wiring: /restart limpa o cache somente após sucesso da Evolution', () => {
  assert.match(
    restart,
    /if\s*\(\s*evoRes\.ok\s*\)\s*\{?\s*limparCodigo\(/
  );
  const iFetch = restart.indexOf('evolutionFetch(');
  const iLimpar = restart.indexOf('limparCodigo(');
  assert.ok(iLimpar > iFetch, 'limparCodigo deve vir depois da resposta da Evolution');
});
