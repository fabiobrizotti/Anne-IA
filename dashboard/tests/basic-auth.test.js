'use strict';

// Contrato de Basic Auth (Task 2): allowlist /api/v1/logs + role 'servico'.
//
// Comportamento exigido pelo task brief:
//   - Basic Auth valido SOMENTE em /api/v1/logs* recebe req.user = servico.
//   - Basic Auth valido fora da allowlist recebe 403 (sem privilégio de admin).
//   - canAccessResource aceita 'servico' apenas para logs read/create.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const DASHBOARD_DIR = path.join(__dirname, '..');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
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

function basicAuthHeaders() {
  return { Authorization: `Basic ${Buffer.from('admin:senha-teste').toString('base64')}` };
}

function dashboard(port, databaseUrl) {
  return spawn(process.execPath, ['src/server.js'], {
    cwd: DASHBOARD_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      EVOLUTION_API_URL: 'http://127.0.0.1:59998',
      EVOLUTION_API_KEY: 'chave-teste',
      DATABASE_URL: databaseUrl || '',
      REDIS_URL: '',
      DASHBOARD_AUTH_ENABLED: 'true',
      DASHBOARD_USERNAME: 'admin',
      DASHBOARD_PASSWORD: 'senha-teste'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

describe('Basic Auth — allowlist /api/v1/logs', () => {
  test('Basic Auth válido em /api/v1/auth/users recebe 403 fora da allowlist', async (t) => {
    const port = await freePort();
    const child = dashboard(port);
    t.after(() => child.kill());

    await waitFor(`http://127.0.0.1:${port}/api/health`, child);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/users`, { headers: basicAuthHeaders() });
    assert.equal(res.status, 403, 'Basic Auth válido fora da allowlist não pode listar usuários');
    const body = await res.json();
    assert.equal(body.success, false);
  });

  test('Basic Auth válido em /api/v1/financeiro recebe 403 fora da allowlist', async (t) => {
    const port = await freePort();
    const child = dashboard(port);
    t.after(() => child.kill());

    await waitFor(`http://127.0.0.1:${port}/api/health`, child);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/financeiro`, { headers: basicAuthHeaders() });
    assert.equal(res.status, 403, 'Basic Auth válido fora da allowlist não pode acessar financeiro');
    const body = await res.json();
    assert.equal(body.success, false);
  });

  test('Basic Auth válido em /api/v1/logs?limit=1 recebe permissão servico (logs.read)', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
    const port = await freePort();
    const child = dashboard(port, process.env.TEST_DATABASE_URL);
    t.after(() => child.kill());

    await waitFor(`http://127.0.0.1:${port}/api/health`, child);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/logs?limit=1`, { headers: basicAuthHeaders() });
    assert.equal(res.status, 200, 'Basic Auth válido dentro da allowlist /api/v1/logs deve receber permissão servico');
    const body = await res.json();
    assert.equal(body.success, true);
  });
});

describe('Contrato estático do middleware Basic Auth', () => {
  const src = fs.readFileSync(path.join(DASHBOARD_DIR, 'src', 'server.js'), 'utf8');

  test('define BASIC_AUTH_ALLOWLIST fixa apenas para /api/v1/logs', () => {
    assert.match(src, /const\s+BASIC_AUTH_ALLOWLIST\s*=\s*\[\s*['"`]\/api\/v1\/logs['"`]\s*\];/);
  });

  test('canAccessResource concede servico apenas para logs read/create', () => {
    assert.match(
      src,
      /if\s*\(user\.role\s*===\s*['"]servico['"]\)\s*return\s+recurso\s*===\s*['"]logs['"]\s*&&\s*\(acao\s*===\s*['"]read['"]\s*\|\|\s*acao\s*===\s*['"]create['"]\);/
    );
  });

  test('Basic Auth válido fora da allowlist recebe 403 sem injetar admin', () => {
    assert.doesNotMatch(src, /id:\s*'basic',\s*role:\s*'admin'/);
    assert.match(src, /Autenticação Basic não habilitada para esta rota\./);
  });

  test('Basic Auth válido dentro da allowlist recebe role servico', () => {
    assert.match(src, /id:\s*'servico-basic',\s*role:\s*'servico'/);
  });
});
