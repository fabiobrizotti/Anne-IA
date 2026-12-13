'use strict';

// Regressões do fluxo de conexão: respostas sem QR e cache do estado.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');

const auth = require('../src/auth');

const DASHBOARD_DIR = path.join(__dirname, '..');

// Credencial de fixture dos usuários de teste criados direto no banco.
// Nunca é impressa em logs nem em mensagens de falha.
const FIXTURE_SENHA = 'senha-t5-fixture';

// Sem banco provisionado (TEST_DATABASE_URL), a autenticação por sessão não é
// possível: os testes de integração que antes usavam Basic Auth agora pulam.
const skipSemSessao = !process.env.TEST_DATABASE_URL;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function dashboard(port, evolutionPort) {
  return spawn(process.execPath, ['src/server.js'], {
    cwd: DASHBOARD_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      EVOLUTION_API_URL: `http://127.0.0.1:${evolutionPort}`,
      EVOLUTION_API_KEY: 'chave-teste',
      DATABASE_URL: process.env.TEST_DATABASE_URL || '',
      REDIS_URL: '',
      DASHBOARD_AUTH_ENABLED: 'true',
      DASHBOARD_USERNAME: 'admin',
      DASHBOARD_PASSWORD: 'senha-teste'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function waitFor(url, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Dashboard encerrou (código ${child.exitCode})`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(250) });
      if (res.ok) return;
    } catch { /* ainda subindo */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Dashboard não escutou em ${url}`);
}

function authHeaders() {
  return { Authorization: `Basic ${Buffer.from('admin:senha-teste').toString('base64')}` };
}

// Obtém cookie de sessão via login real (POST /api/v1/auth/login) — usado
// apenas quando TEST_DATABASE_URL está definido (banco provisionado).
// `identifier`/`password` permitem logar como usuários de teste (Task 5).
async function loginSession(port, identifier, password) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({
      identifier: identifier || process.env.DASHBOARD_EMAIL || 'admin@anne-ia.local',
      password: password || process.env.DASHBOARD_PASSWORD || 'senha-teste',
      remember_me: false
    })
  });
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie().join('; ')
    : (res.headers.get('set-cookie') || '');
  const pair = raw.split(';')[0];
  const eq = pair.indexOf('=');
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1);
  if (!name) return '';
  return `${name}=${value}`;
}

// Caso (f) da Task 5: o fluxo QR sem `number` mantém as duas consultas ao
// próprio /connect exigidas abaixo (o polling de QR não muda).
test(`connect espera o QR quando a primeira resposta da Evolution vem vazia${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  let connectCalls = 0;
  const evolution = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/instance/connect/diag') {
      connectCalls += 1;
      const body = connectCalls === 1
        ? { instance: { instanceName: 'diag', state: 'connecting' } }
        : { pairingCode: null, code: 'QR-BAILEYS', base64: 'QUJD', count: 1 };
      res.end(JSON.stringify(body));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const evolutionPort = await listen(evolution);
  const port = await freePort();
  const child = dashboard(port, evolutionPort);
  t.after(() => { child.kill(); evolution.close(); });

  await waitFor(`http://127.0.0.1:${port}/api/health`, child);

  const cookie = process.env.TEST_DATABASE_URL ? await loginSession(port) : '';
  const headers = cookie ? { Cookie: cookie } : authHeaders();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/instances/diag/connect`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.base64, 'QUJD');
  assert.ok(connectCalls >= 2, `esperava nova consulta à Evolution, houve ${connectCalls}`);
});

test(`status não é cacheado pelo navegador${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  const evolution = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ instance: { instanceName: 'diag', state: 'connecting' } }));
  });
  const evolutionPort = await listen(evolution);
  const port = await freePort();
  const child = dashboard(port, evolutionPort);
  t.after(() => { child.kill(); evolution.close(); });

  await waitFor(`http://127.0.0.1:${port}/api/health`, child);

  const cookie = process.env.TEST_DATABASE_URL ? await loginSession(port) : '';
  const headers = cookie ? { Cookie: cookie } : authHeaders();
  const url = `http://127.0.0.1:${port}/api/v1/instances/diag/status`;
  const first = await fetch(url, { headers });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('cache-control') || '', /no-store/);

  const second = await fetch(url, {
    headers: { ...headers, 'If-None-Match': first.headers.get('etag') || '"estado-antigo"' }
  });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).state, 'connecting');
});

// ---------------------------------------------------------------------------
// Task 5 — single-flight, limites e invalidação do cache de pareamento.
// ---------------------------------------------------------------------------

// Servidor fake da Evolution que registra cada chamada como
// "MÉTODO /caminho?query" para contagem por caminho nos casos (a) a (g).
function fakeEvolution(handler) {
  const chamadas = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    chamadas.push(`${req.method} ${url.pathname}${url.search}`);
    res.setHeader('Content-Type', 'application/json');
    handler(url, res);
  });
  return { server, chamadas };
}

const contarCaminho = (chamadas, trecho) => chamadas.filter((c) => c.includes(trecho)).length;

// Sobe dashboard + Evolution fake e registra a desligada em t.after.
async function subirCenario(t, handler) {
  const { server: evolution, chamadas } = fakeEvolution(handler);
  const evolutionPort = await listen(evolution);
  const port = await freePort();
  const child = dashboard(port, evolutionPort);
  t.after(() => { child.kill(); evolution.close(); });
  await waitFor(`http://127.0.0.1:${port}/api/health`, child);
  return { port, chamadas };
}

// Cria um usuário de teste direto no banco: a API não expõe POST /users e o
// register retorna 503 sem as chaves LGPD. Devolve a rotina de remoção; a
// senha e o hash nunca saem desta função.
async function criarUsuario(pool, { customerCode, email, senha, role, clienteId = null }) {
  const hash = await auth.hashPassword(senha);
  const { rows } = await pool.query(
    `INSERT INTO dashboard_usuarios (customer_code, status, role, cliente_id)
     VALUES ($1, 'ativo', $2, $3) RETURNING id`,
    [customerCode, role, clienteId]
  );
  const userId = rows[0].id;
  await pool.query('INSERT INTO dashboard_identidades (user_id, nome) VALUES ($1, $2)', [userId, `Fixture Task 5 (${role})`]);
  await pool.query('INSERT INTO dashboard_contatos (user_id, email) VALUES ($1, $2)', [userId, email]);
  await pool.query('INSERT INTO dashboard_credenciais (user_id, password_hash) VALUES ($1, $2)', [userId, hash]);
  return () => pool.query('DELETE FROM dashboard_usuarios WHERE id = $1', [userId]);
}

test(`(a) connect paralelo na mesma instância usa uma única chamada com number${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  let sequencia = 0;
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname === '/instance/connect/pair-a' && url.searchParams.has('number')) {
      sequencia += 1;
      // Atraso para a segunda requisição chegar com a promessa ainda em voo.
      setTimeout(() => res.end(JSON.stringify({ pairingCode: `PAR${sequencia}`, count: 1 })), 100);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const cookie = await loginSession(port);
  assert.ok(cookie, 'esperava cookie de sessão após login do admin');
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  const url = `http://127.0.0.1:${port}/api/v1/instances/pair-a/connect?number=5511999990011`;

  const [r1, r2] = await Promise.all([
    fetch(url, { method: 'POST', headers, body: '{}' }),
    fetch(url, { method: 'POST', headers, body: '{}' })
  ]);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const b1 = await r1.json();
  const b2 = await r2.json();
  assert.ok(b1.data.pairingCode, 'a primeira resposta deve trazer o pairingCode');
  assert.equal(b1.data.pairingCode, b2.data.pairingCode, 'as duas respostas devem devolver o mesmo código');
  assert.equal(typeof b1.data.expiresAt, 'number', 'expiresAt deve estar presente');
  assert.equal(typeof b1.data.validade_ms, 'number', 'validade_ms deve estar presente');
  assert.ok(b1.data.validade_ms >= 0, 'validade_ms não pode ser negativo');
  assert.equal(
    contarCaminho(chamadas, '?number='),
    1,
    `esperava uma única chamada com number, houve ${contarCaminho(chamadas, '?number=')}`
  );
});

test(`(b) admins distintos com números distintos: códigos e chamadas distintos${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname.startsWith('/instance/connect/') && url.searchParams.has('number')) {
      const instancia = url.pathname.split('/').pop();
      res.end(JSON.stringify({ pairingCode: `COD-${instancia}`, count: 1 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query(`DELETE FROM dashboard_usuarios WHERE customer_code = 'T5-ADMIN-B'`);
  const removerAdminB = await criarUsuario(pool, {
    customerCode: 'T5-ADMIN-B',
    email: 't5-admin-b@teste.local',
    senha: FIXTURE_SENHA,
    role: 'admin'
  });
  t.after(async () => {
    await removerAdminB().catch(() => {});
    await pool.end().catch(() => {});
  });

  const cookieA = await loginSession(port); // admin provisionado
  const cookieB = await loginSession(port, 't5-admin-b@teste.local', FIXTURE_SENHA);
  assert.ok(cookieA, 'esperava sessão do admin provisionado');
  assert.ok(cookieB, 'esperava sessão do admin B');

  const base = `http://127.0.0.1:${port}/api/v1/instances`;
  const rA = await fetch(`${base}/pair-b1/connect?number=5511999990012`, {
    method: 'POST',
    headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
    body: '{}'
  });
  const rB = await fetch(`${base}/pair-b2/connect?number=5511999990023`, {
    method: 'POST',
    headers: { Cookie: cookieB, 'Content-Type': 'application/json' },
    body: '{}'
  });

  assert.equal(rA.status, 200);
  assert.equal(rB.status, 200);
  const bA = await rA.json();
  const bB = await rB.json();
  assert.equal(bA.data.pairingCode, 'COD-pair-b1');
  assert.equal(bB.data.pairingCode, 'COD-pair-b2');
  assert.notEqual(bA.data.pairingCode, bB.data.pairingCode, 'cada instância tem seu código');
  assert.equal(contarCaminho(chamadas, '/instance/connect/pair-b1?number='), 1);
  assert.equal(contarCaminho(chamadas, '/instance/connect/pair-b2?number='), 1);
});

test(`(c) operador de A em B: 403 e zero chamadas à Evolution${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname.startsWith('/instance/connect/') && url.searchParams.has('number')) {
      const instancia = url.pathname.split('/').pop();
      res.end(JSON.stringify({ pairingCode: `COD-${instancia}`, count: 1 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  // Limpeza prévia cobre resíduo de uma execução interrompida.
  await pool.query(`DELETE FROM dashboard_usuarios WHERE customer_code = 'T5-OPERADOR-A'`);
  await pool.query(`DELETE FROM clientes WHERE id = 'pair-a-teste'`);
  await pool.query(`INSERT INTO clientes (id, nome) VALUES ('pair-a-teste', 'Parceiro A (fixture Task 5)')`);
  const removerOperador = await criarUsuario(pool, {
    customerCode: 'T5-OPERADOR-A',
    email: 't5-op-a@teste.local',
    senha: FIXTURE_SENHA,
    role: 'operador',
    clienteId: 'pair-a-teste'
  });
  t.after(async () => {
    await removerOperador().catch(() => {});
    await pool.query(`DELETE FROM clientes WHERE id = 'pair-a-teste'`).catch(() => {});
    await pool.end().catch(() => {});
  });

  const cookieOp = await loginSession(port, 't5-op-a@teste.local', FIXTURE_SENHA);
  assert.ok(cookieOp, 'esperava sessão do operador');
  const headers = { Cookie: cookieOp, 'Content-Type': 'application/json' };
  const base = `http://127.0.0.1:${port}/api/v1/instances`;

  const negado = await fetch(`${base}/pair-b-teste/connect?number=5511999990034`, {
    method: 'POST',
    headers,
    body: '{}'
  });
  assert.equal(negado.status, 403, 'operador de A não pode gerar código em B');
  assert.equal(chamadas.length, 0, `nenhuma chamada à Evolution antes da autorização, houve ${chamadas.length}`);

  // Controle positivo: no instance próprio o operador segue para a Evolution.
  const permitido = await fetch(`${base}/pair-a-teste/connect?number=5511999990034`, {
    method: 'POST',
    headers,
    body: '{}'
  });
  assert.equal(permitido.status, 200, 'no instance próprio o operador não recebe 403');
  assert.equal(contarCaminho(chamadas, '/instance/connect/pair-a-teste?number='), 1);
});

test(`(d) código expirado gera nova chamada à Evolution${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  let sequencia = 0;
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname === '/instance/connect/pair-d' && url.searchParams.has('number')) {
      sequencia += 1;
      res.end(JSON.stringify({ pairingCode: `EXP${sequencia}`, count: 1 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const cookie = await loginSession(port);
  assert.ok(cookie, 'esperava cookie de sessão após login do admin');
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  const url = `http://127.0.0.1:${port}/api/v1/instances/pair-d/connect?number=5511999990045`;

  const primeira = await (await fetch(url, { method: 'POST', headers, body: '{}' })).json();
  assert.equal(primeira.data.pairingCode, 'EXP1');
  assert.equal(typeof primeira.data.expiresAt, 'number');
  assert.equal(contarCaminho(chamadas, '?number='), 1);

  // TTL fixo de 60 s: espera até o expiresAt devolvido pelo próprio servidor.
  await new Promise((resolve) => setTimeout(resolve, primeira.data.expiresAt - Date.now() + 300));

  const segunda = await (await fetch(url, { method: 'POST', headers, body: '{}' })).json();
  assert.equal(segunda.data.pairingCode, 'EXP2', 'com o código vencido deve vir um código novo');
  assert.equal(contarCaminho(chamadas, '?number='), 2, 'o vencido exige nova chamada à Evolution');
});

test(`(e) /restart e /status com state open invalidam o cache${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  let sequencia = 0;
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname === '/instance/connect/pair-e' && url.searchParams.has('number')) {
      sequencia += 1;
      res.end(JSON.stringify({ pairingCode: `INV${sequencia}`, count: 1 }));
      return;
    }
    if (url.pathname === '/instance/restart/pair-e') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/instance/connectionState/pair-e') {
      res.end(JSON.stringify({ instance: { instanceName: 'pair-e', state: 'open' } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const cookie = await loginSession(port);
  assert.ok(cookie, 'esperava cookie de sessão após login do admin');
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  const base = `http://127.0.0.1:${port}/api/v1/instances/pair-e`;
  const conectar = async () => (await fetch(`${base}/connect?number=5511999990056`, { method: 'POST', headers, body: '{}' })).json();

  // Sem invalidação o cache devolve o mesmo código e não repete a chamada.
  assert.equal((await conectar()).data.pairingCode, 'INV1');
  assert.equal((await conectar()).data.pairingCode, 'INV1');
  assert.equal(contarCaminho(chamadas, '?number='), 1);

  const restart = await fetch(`${base}/restart`, { method: 'POST', headers });
  assert.equal(restart.status, 200);
  assert.equal((await restart.json()).success, true, 'restart deve ter sucesso na Evolution');
  assert.equal((await conectar()).data.pairingCode, 'INV2', 'restart bem-sucedido limpa o cache');
  assert.equal(contarCaminho(chamadas, '?number='), 2);

  const status = await fetch(`${base}/status`, { headers });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).state, 'open');
  assert.equal((await conectar()).data.pairingCode, 'INV3', 'state open limpa o cache');
  assert.equal(contarCaminho(chamadas, '?number='), 3);
});

test(`(g) falha da Evolution preserva o status e não fica em cache${skipSemSessao ? ' [skip: sem TEST_DATABASE_URL]' : ''}`, { skip: skipSemSessao }, async (t) => {
  const { port, chamadas } = await subirCenario(t, (url, res) => {
    if (url.pathname === '/instance/connect/pair-f' && url.searchParams.has('number')) {
      res.statusCode = 503;
      res.end(JSON.stringify({ message: 'Evolution em manutenção' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const cookie = await loginSession(port);
  assert.ok(cookie, 'esperava cookie de sessão após login do admin');
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  const url = `http://127.0.0.1:${port}/api/v1/instances/pair-f/connect?number=5511999990067`;

  const primeira = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(primeira.status, 503, 'o status da Evolution deve ser repassado');
  const corpo = await primeira.json();
  assert.equal(corpo.success, false);
  assert.match(corpo.error, /Evolution em manutenção/);

  const segunda = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(segunda.status, 503, 'falha não pode ficar em cache: a nova tentativa deve chegar à Evolution');
  assert.equal(contarCaminho(chamadas, '?number='), 2);
});
