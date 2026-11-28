const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const crypto = require('crypto');
const Redis = require('ioredis');
const auth = require('./auth');
const logger = require('./logger');
const { normalizarLinhaUsoTokens, normalizarLinhaSpendLog, mesclarLinhasUso, construirDadosFinanceiro } = require('./financeiro');
const { criarSyncModelos } = require('./modelos-sync');
const { criarAdapterLiteLLM } = require('./modelos-sync-litellm');
const { criarAdapterLangfuse } = require('./modelos-sync-langfuse');
const { slugModelo } = require('./modelos-sync-mapping');
const { obterOuCriarCodigo, guardarCodigo, limparCodigo } = require('./pairing-cache');
const { isAdmin, requireAdmin } = require('./guards');
const { coletarMetricas, criarCacheMetricas } = require('./metrics');

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL || 'http://evolution-api:8080';
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const LITELLM_URL = process.env.LITELLM_URL || 'http://litellm:4000/v1';
const LITELLM_API_KEY = process.env.LITELLM_API_KEY || '';

// Pool PostgreSQL (dimensionado para alta concorrência e proteção contra queries lentas)
// statement_timeout removido — PgBouncer não aceita como parâmetro de startup;
// o timeout é configurado no nível da role via ALTER ROLE ... SET statement_timeout
let pool = null;
if (DATABASE_URL) {
  pool = new Pool({
    connectionString: DATABASE_URL,
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
  pool.on('error', (err) => {
    console.error('[db] Erro inesperado no pool do Postgres:', err.message);
  });
} else {
  console.error('[db] DATABASE_URL não configurada. Schema deve ser provisionado por setup/postgres/init.sql.');
}

// Pool somente-leitura do LiteLLM (spend log). Sem URL o financeiro falha fechado.
const LITELLM_DATABASE_URL = process.env.LITELLM_DATABASE_URL || '';
let gatewayPool = null;
if (LITELLM_DATABASE_URL) {
  gatewayPool = new Pool({
    connectionString: LITELLM_DATABASE_URL,
    max: 4,
    idleTimeoutMillis: 10000,
    // O primeiro acesso após o boot pode levar >2s (DNS do PgBouncer +
    // handshake SCRAM). Com 2s o financeiro devolvia 503 nas primeiras
    // requisições do CI mesmo com a fixture carregada.
    connectionTimeoutMillis: 10000
  });
  gatewayPool.on('error', (err) => {
    console.error('[db-gateway] Erro inesperado no pool do LiteLLM:', err.message);
  });
}

// Injeta o pool no logger ANTES de qualquer rota poder logar.
logger.init(pool);

// Catálogo de modelos como fonte única: as rotas de escrita propagam para os
// dois serviços. As rotas já exigem pool; sem ele o dashboard continua subindo.
const LITELLM_BASE = LITELLM_URL.replace(/\/v1\/?$/, '');
const syncModelos = pool
  ? criarSyncModelos({
    pool,
    litellm: criarAdapterLiteLLM({ baseUrl: LITELLM_BASE, masterKey: LITELLM_API_KEY }),
    langfuse: criarAdapterLangfuse({
      host: process.env.LANGFUSE_HOST || 'http://langfuse-web:3000',
      publicKey: process.env.LANGFUSE_PUBLIC_KEY || '',
      secretKey: process.env.LANGFUSE_SECRET_KEY || ''
    })
  })
  : null;

// Redis client para rate limiting distribuído.
// Sem REDIS_URL o rate limit cai no fallback em memória (fail-open) em vez de
// tentar uma credencial fixa — evita WRONGPASS/NOAUTH a cada requisição.
const REDIS_URL = process.env.REDIS_URL || '';
const redisRateLimit = REDIS_URL
  ? new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => Math.min(times * 100, 3000),
    lazyConnect: true
  })
  : null;

if (redisRateLimit) {
  redisRateLimit.on('error', (err) => {
    console.error('[redis-rate-limit] Erro:', err.message);
    logger.writeLogThrottled(
      'redis_rate_limit',
      5 * 60 * 1000,
      'warn',
      'redis',
      `Rate limit distribuído indisponível: ${err.message}`,
      { host: 'redis' }
    ).catch(() => {});
  });
  redisRateLimit.connect().catch(() => {});
} else {
  console.warn('[redis-rate-limit] REDIS_URL ausente: usando rate limit em memória.');
}

// Middlewares de Parsing e Segurança Defensiva
app.disable('x-powered-by');
// Trust proxy: se NGINX_TRUST_PROXY_IP definido, usa ele (IP do container Nginx na rede frontend)
// Caso contrário, mantém 'loopback' (apenas localhost) para compatibilidade com acesso direto
const trustProxyIp = process.env.NGINX_TRUST_PROXY_IP || 'loopback';
app.set('trust proxy', trustProxyIp);
app.use(express.json({ limit: '256kb' }));

// Interceptação de acesso: método, rota declarada, status e latência.
// Roda no `finish`, quando req.user já foi resolvido pelo middleware de auth.
app.use(logger.requestLogger());

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none';"
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// CORS restrito para origins permitidos (Tailscale + localhost)
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:5678',
  process.env.DASHBOARD_TAILSCALE_URL,
  process.env.N8N_TAILSCALE_URL,
  `http://${process.env.TAILSCALE_HOSTNAME}:${process.env.DASHBOARD_PORT}`,
  `http://${process.env.TAILSCALE_HOSTNAME}:${process.env.N8N_PORT}`,
  `http://${process.env.TAILSCALE_HOSTNAME}.tailnet:${process.env.DASHBOARD_PORT}`,
  `http://${process.env.TAILSCALE_HOSTNAME}.tailnet:${process.env.N8N_PORT}`,
].filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  next();
});

// Helper de resolução de sessão server-side (opaque session cookie)
async function resolveSessionUser(req) {
  if (!pool) return null;
  const cookies = auth.parseCookies(req);
  const token = cookies['__Host-sid'] || cookies['sid'];
  if (!token) return null;

  const tokenHash = auth.hashSessionToken(token);
  try {
    const res = await pool.query(
      `SELECT s.id_hash, s.user_id, s.expira_em, u.customer_code, u.status, u.role, u.cliente_id,
              COALESCE(i.nome, 'Operador') AS nome, c.email
       FROM dashboard_sessoes s
       JOIN dashboard_usuarios u ON u.id = s.user_id
       LEFT JOIN dashboard_identidades i ON i.user_id = u.id
       LEFT JOIN dashboard_contatos c ON c.user_id = u.id
       WHERE s.id_hash = $1 AND s.expira_em > NOW() AND s.revogado_em IS NULL AND u.status = 'ativo'`,
      [tokenHash]
    );
    if (res.rowCount === 0) return null;
    const row = res.rows[0];

    // Atualiza sliding window em background.
    // Throttle de 5 minutos: sem ele, CADA requisição autenticada disparava um
    // UPDATE em dashboard_sessoes — e o trigger de auditoria gravava uma linha
    // em auditoria_geral por request (amplificação de escrita desnecessária).
    pool.query(
      `UPDATE dashboard_sessoes
       SET ultimo_uso = NOW(), expira_em = NOW() + INTERVAL '30 minutes'
       WHERE id_hash = $1
         AND ultimo_uso < NOW() - INTERVAL '5 minutes'`,
      [tokenHash]
    ).catch(() => {});

    return {
      id: row.user_id,
      customer_code: row.customer_code,
      nome: row.nome,
      email: row.email,
      role: row.role,
      cliente_id: row.cliente_id
    };
  } catch (err) {
    console.error('[auth] Erro ao validar sessão:', err.message);
    return null;
  }
}

// Fallback de Basic Auth para automações headless (n8n/scripts locais)
const authEnabled = process.env.DASHBOARD_AUTH_ENABLED === 'true';
const authUser = process.env.DASHBOARD_USERNAME || 'admin';
const authPass = process.env.DASHBOARD_PASSWORD || '';
// Allowlist de rotas que podem usar Basic Auth: apenas a leitura/escrita de logs.
const BASIC_AUTH_ALLOWLIST = ['/api/v1/logs'];

function verifyBasicAuth(req) {
  if (!authEnabled || !authPass) return false;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ')) return false;

  try {
    const credentials = Buffer.from(authHeader.split(' ')[1], 'base64').toString('ascii');
    const separatorIdx = credentials.indexOf(':');
    if (separatorIdx === -1) return false;

    const user = credentials.substring(0, separatorIdx);
    const pass = credentials.substring(separatorIdx + 1);

    const userBuf = Buffer.from(user);
    const authUserBuf = Buffer.from(authUser);
    const passBuf = Buffer.from(pass);
    const authPassBuf = Buffer.from(authPass);

    const userMatch = userBuf.length === authUserBuf.length && crypto.timingSafeEqual(userBuf, authUserBuf);
    const passMatch = passBuf.length === authPassBuf.length && crypto.timingSafeEqual(passBuf, authPassBuf);
    return userMatch && passMatch;
  } catch (_e) {
    return false;
  }
}

// Gatekeeper de navegação da interface Vanilla
app.get(['/', '/index.html'], async (req, res, next) => {
  const user = await resolveSessionUser(req);
  if (!user && !verifyBasicAuth(req)) {
    return res.redirect('/login.html');
  }
  next();
});

app.get('/login.html', async (req, res, next) => {
  const user = await resolveSessionUser(req);
  if (user || verifyBasicAuth(req)) {
    return res.redirect('/');
  }
  next();
});

// Arquivos estáticos da interface Vanilla
app.use(express.static(path.join(__dirname, '../public')));

// ============================================================================
// MIDDLEWARE DE AUTENTICAÇÃO PARA /api/v1/* (deve vir ANTES dos endpoints)
// ============================================================================

app.use('/api/v1', async (req, res, next) => {
  // Autentica TODAS as rotas /api/v1/* (incluindo /auth/*)
  // O middleware de login/register em /api/v1/auth lida com suas próprias validações

  // req.originalUrl contém o caminho completo incluindo /api/v1
  const fullPath = req.originalUrl || req.url;

  const user = await resolveSessionUser(req);
  if (user) {
    req.user = user;
    return next();
  }

  const ip = req.ip || req.socket.remoteAddress || '';
  const basicIdentifier = `basic:${authUser}`;
  let basicValid = false;

  if (authEnabled && authPass && String(req.headers.authorization || '').startsWith('Basic ')) {
    const bfCheck = auth.checkBruteForce(ip, basicIdentifier);
    if (bfCheck.blocked) {
      return res.status(429).json({ success: false, error: bfCheck.error });
    }
    basicValid = verifyBasicAuth(req);
    if (basicValid) {
      auth.resetBruteForce(ip, basicIdentifier);
    } else {
      auth.recordBruteForceFailure(ip, basicIdentifier);
    }
  }

  if (basicValid) {
    const isLogsRoute = BASIC_AUTH_ALLOWLIST.some((prefix) => fullPath.startsWith(prefix));
    const basicAllowedHere = isLogsRoute;

    if (!basicAllowedHere) {
      // Basic Auth válido fora da allowlist não recebe privilégio algum.
      return res.status(403).json({ success: false, error: 'Autenticação Basic não habilitada para esta rota.' });
    }

    if (isLogsRoute) {
      req.user = { id: 'servico-basic', role: 'servico', nome: 'Integração' };
    }
    return next();
  }

  // Permite rotas públicas de auth sem autenticação
  if (fullPath.startsWith('/api/v1/auth/') &&
      (fullPath === '/api/v1/auth/login' ||
       fullPath === '/api/v1/auth/register' ||
       fullPath.startsWith('/api/v1/auth/legal/'))) {
    return next();
  }

  // Ingestão externa de logs (n8n/Evolution/scripts): autenticada por
  // X-Log-Token dentro do próprio handler, não por sessão de navegador.
  if (req.method === 'POST' && fullPath.startsWith('/api/v1/logs/ingest')) {
    return next();
  }

  res.status(401).json({ success: false, error: 'Sessão expirada ou não autenticada.' });
});

// Helpers de Autorização RBAC / Isolamento Multi-Tenant
function canAccessInstance(req, targetId) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  if (!req.user.cliente_id || !targetId) return false;
  return String(req.user.cliente_id).trim().toLowerCase() === String(targetId).trim().toLowerCase();
}

// Helper de requisição para a Evolution API
async function evolutionFetch(endpoint, options = {}) {
  const url = `${EVOLUTION_API_URL}${endpoint}`;
  const headers = {
    'apikey': EVOLUTION_API_KEY,
    'Content-Type': 'application/json',
    'Origin': process.env.DASHBOARD_TAILSCALE_URL || 'http://anneia-vps:41283',
    ...(options.headers || {})
  };

  try {
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, data };
  } catch (err) {
    console.error(`[evolution-api] Falha ao chamar ${endpoint}:`, err.message);
    return { status: 502, ok: false, data: { error: 'Evolution API indisponível no momento' } };
  }
}

// Extrai mensagem limpa de erro da Evolution API (NestJS/Baileys)
function extractEvoError(data, defaultMsg = 'Falha na comunicação com a Evolution API') {
  if (!data) return defaultMsg;
  if (typeof data === 'string') return data;
  if (Array.isArray(data.response?.message) && data.response.message.length > 0) {
    return data.response.message.join(', ');
  }
  if (typeof data.response?.message === 'string') return data.response.message;
  if (Array.isArray(data.message) && data.message.length > 0) {
    return data.message.join(', ');
  }
  if (typeof data.message === 'string') return data.message;
  if (typeof data.error === 'string') return data.error;
  return defaultMsg;
}

// Normaliza números de telefone garantindo DDI do Brasil (55) quando omitido
function normalizePhoneNumber(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  // Se tem 10 ou 11 dígitos (DDD + número no Brasil sem o DDI 55)
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  return digits;
}

// -----------------------------------------------------------------------------
// ROTAS DA API REST (v1)
// -----------------------------------------------------------------------------

// Healthcheck
// Expõe a revisão em execução para que a atualização da VPS seja verificável
// de fora: se o `sha` aqui não bate com o HEAD do GitHub, o deploy não aplicou.
// Sem segredos — apenas versão, hash curto do commit e uptime.
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: process.env.APP_VERSION || 'unknown',
    sha: process.env.GIT_SHA || 'unknown',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// -----------------------------------------------------------------------------
// ENDPOINTS DE AUTENTICAÇÃO E GOVERNANÇA LGPD (v1)
// -----------------------------------------------------------------------------

app.use('/api/v1/auth', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
});

// GET /api/v1/auth/legal/:tipo - Termos de Uso e Política de Privacidade
app.get('/api/v1/auth/legal/:tipo', (req, res) => {
  const doc = auth.legalTexts[req.params.tipo];
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Documento legal não encontrado.' });
  }
  res.json({ success: true, data: doc });
});

// POST /api/v1/auth/login
app.post('/api/v1/auth/login', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Banco de dados não disponível' });
  const ip = req.ip || req.socket.remoteAddress || '';
  const userAgent = req.headers['user-agent'] || '';
  const { identifier, password, remember_me } = req.body || {};

  const cleanId = String(identifier || '').trim().toLowerCase();
  const cleanPass = String(password || '');

  if (!cleanId || !cleanPass) {
    return res.status(400).json({ success: false, error: 'Identificador e senha são obrigatórios.' });
  }

  // Rate limiting contra brute force
  const bfCheck = auth.checkBruteForce(ip, cleanId);
  if (bfCheck.blocked) {
    await auth.recordAudit(pool, {
      identificador: cleanId,
      evento: 'LOGIN_LOCKOUT',
      sucesso: false,
      ip,
      userAgent,
      detalhes: { remainingSeconds: bfCheck.remainingSeconds, reason: bfCheck.reason }
    });
    logger.writeLog('warn', 'auth', 'Login bloqueado temporariamente por excesso de tentativas', {
      ip: logger.maskIp(ip),
      motivo: bfCheck.reason || 'brute_force',
      retry_after_s: bfCheck.remainingSeconds
    }).catch(() => {});
    res.setHeader('Retry-After', String(bfCheck.remainingSeconds));
    return res.status(429).json({
      success: false,
      error: bfCheck.error
    });
  }

  try {
    const userRes = await pool.query(
      `SELECT u.id, u.customer_code, u.status, u.role, u.cliente_id,
              COALESCE(i.nome, 'Operador') AS nome, c.email, cr.password_hash
       FROM dashboard_usuarios u
       LEFT JOIN dashboard_identidades i ON i.user_id = u.id
       LEFT JOIN dashboard_contatos c ON c.user_id = u.id
       LEFT JOIN dashboard_credenciais cr ON cr.user_id = u.id
       WHERE (LOWER(c.email) = $1 OR UPPER(u.customer_code) = UPPER($1))
       LIMIT 1`,
      [cleanId]
    );

    const user = userRes.rows[0];
    const passwordMatch = user ? await auth.verifyPassword(cleanPass, user.password_hash) : await auth.verifyPassword(cleanPass, null);

    if (!user || !passwordMatch || user.status !== 'ativo') {
      auth.recordBruteForceFailure(ip, cleanId);
      const motivo = !user ? 'usuario_nao_encontrado' : (user.status !== 'ativo' ? 'usuario_inativo' : 'senha_incorreta');
      await auth.recordAudit(pool, {
        userId: user ? user.id : null,
        identificador: cleanId,
        evento: 'LOGIN_FAIL',
        sucesso: false,
        ip,
        userAgent,
        detalhes: { motivo }
      });
      logger.writeLog('warn', 'auth', `Falha de login (${motivo})`, {
        ip: logger.maskIp(ip),
        motivo
      }).catch(() => {});
      return res.status(401).json({ success: false, error: 'E-mail ou senha incorretos.' });
    }

    // Sucesso: reseta rate limit
    auth.resetBruteForce(ip, cleanId);

    // Rehash transparente se parâmetros scrypt estiverem defasados (Decisão 2)
    if (auth.needsRehash(user.password_hash)) {
      try {
        const upgradedHash = await auth.hashPassword(cleanPass);
        await pool.query(
          `UPDATE dashboard_credenciais
           SET password_hash = $1, atualizado_em = NOW()
           WHERE user_id = $2`,
          [upgradedHash, user.id]
        );
      } catch (rehashErr) {
        console.error('[auth] Falha no rehash transparente:', rehashErr.message);
      }
    }

    // Duração da sessão: 30 dias se 'remember_me', senão 8 horas
    const maxAgeSeconds = remember_me ? (30 * 24 * 60 * 60) : (8 * 60 * 60);
    const sessionToken = auth.generateSessionToken();
    const tokenHash = auth.hashSessionToken(sessionToken);

    await pool.query(
      `INSERT INTO dashboard_sessoes (id_hash, user_id, ip, user_agent, expira_em)
       VALUES ($1, $2, $3, $4, NOW() + make_interval(secs => $5))`,
      [tokenHash, user.id, ip, userAgent, maxAgeSeconds]
    );

    auth.setSessionCookie(req, res, sessionToken, maxAgeSeconds);

    await auth.recordAudit(pool, {
      userId: user.id,
      identificador: cleanId,
      evento: 'LOGIN_OK',
      sucesso: true,
      ip,
      userAgent,
      detalhes: { remember_me: !!remember_me }
    });

    logger.writeLog('info', 'auth', `Login: ${user.customer_code}`, {
      role: user.role,
      ip: logger.maskIp(ip),
      lembrar: !!remember_me
    }, user.cliente_id).catch(() => {});

    res.json({
      success: true,
      data: {
        id: user.id,
        nome: user.nome,
        email: user.email,
        role: user.role,
        customer_code: user.customer_code
      }
    });
  } catch (err) {
    if (err.status === 503) {
      res.setHeader('Retry-After', String(err.retryAfter || 1));
      return res.status(503).json({ success: false, error: err.message });
    }
    console.error('[auth] Erro no login:', err.message);
    res.status(500).json({ success: false, error: 'Erro interno ao processar autenticação.' });
  }
});

const registerIpMap = new Map();
function checkRegisterRateLimit(ip) {
  const now = Date.now();
  const clean = String(ip || 'local').trim();
  const entry = registerIpMap.get(clean) || { count: 0, first: now };
  if (now - entry.first > 15 * 60 * 1000) {
    registerIpMap.set(clean, { count: 1, first: now });
    return true;
  }
  if (entry.count >= 5) return false;
  entry.count += 1;
  registerIpMap.set(clean, entry);
  return true;
}

// POST /api/v1/auth/register - Restrito ao usuário mestre do .env
app.post('/api/v1/auth/register', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Banco de dados não disponível' });

  // Verifica se é o usuário mestre (admin do .env)
  const masterUsername = process.env.DASHBOARD_USERNAME || 'admin';
  const masterEmail = process.env.DASHBOARD_EMAIL || 'admin@anne-ia.local';
  const user = await resolveSessionUser(req);

  const isMaster = user && (user.customer_code?.startsWith('ADM-') || user.email === masterEmail || user.nome?.includes(masterUsername));
  if (!isMaster) {
    await auth.recordAudit(pool, {
      identificador: 'unknown',
      evento: 'REGISTER_DENIED_NOT_MASTER',
      sucesso: false,
      ip: req.ip || '',
      userAgent: req.headers['user-agent'] || '',
      detalhes: { reason: 'apenas_usuario_mestre' }
    });
    return res.status(403).json({
      success: false,
      error: 'Apenas o administrador mestre (configurado no .env) pode criar novas contas.'
    });
  }

  const ip = req.ip || req.socket.remoteAddress || '';
  const userAgent = req.headers['user-agent'] || '';

  if (!checkRegisterRateLimit(ip)) {
    return res.status(429).json({
      success: false,
      error: 'Muitas tentativas de cadastro a partir deste endereço. Tente novamente mais tarde.'
    });
  }

  const { nome, cpf, data_nascimento, email, telefone, password, aceitou_termos, aceitou_privacidade } = req.body || {};

  // Validação de consentimento LGPD obrigatório (unchecked by default)
  if (aceitou_termos !== true || aceitou_privacidade !== true) {
    return res.status(400).json({
      success: false,
      error: 'É obrigatório aceitar os Termos de Uso e a Política de Privacidade para prosseguir.'
    });
  }

  // Validação de campos
  const cleanNome = String(nome || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCpf = String(cpf || '').replace(/\D/g, '');
  const cleanTelefone = String(telefone || '').replace(/\D/g, '');
  const cleanPass = String(password || '');

  if (!cleanNome || cleanNome.split(/\s+/).length < 2) {
    return res.status(400).json({ success: false, error: 'Informe seu nome completo (nome e sobrenome).' });
  }

  if (!auth.validateCpf(cleanCpf)) {
    return res.status(400).json({ success: false, error: 'CPF inválido.' });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ success: false, error: 'E-mail corporativo inválido.' });
  }

  const passCheck = auth.validatePassword(cleanPass);
  if (!passCheck.valid) {
    return res.status(400).json({ success: false, error: passCheck.error });
  }

  // Validação de maioridade (>= 18 anos)
  if (data_nascimento) {
    const dob = new Date(data_nascimento);
    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const m = today.getMonth() - dob.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) age--;
    if (isNaN(age) || age < 18) {
      return res.status(400).json({ success: false, error: 'O cadastro é restrito a maiores de 18 anos.' });
    }
  }

  let cpfHash;
  let cpfCifrado;
  try {
    cpfHash = auth.hashCpf(cleanCpf);
    cpfCifrado = auth.encryptCpf(cleanCpf);
  } catch (err) {
    console.error('[auth] Chaves LGPD ausentes no cadastro:', err.message);
    logger.writeLog('error', 'auth', 'Cadastro recusado: chaves de criptografia LGPD não configuradas', {
      ip: logger.maskIp(ip)
    }).catch(() => {});
    return res.status(503).json({ success: false, error: 'Chaves de criptografia LGPD não configuradas. Contate o administrador.' });
  }
  let passwordHash;
  try {
    passwordHash = await auth.hashPassword(cleanPass);
  } catch (err) {
    if (err.status === 503) {
      res.setHeader('Retry-After', String(err.retryAfter || 1));
      return res.status(503).json({ success: false, error: err.message });
    }
    throw err;
  }
  const customerCode = `CLI-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const client = await pool.connect();
  try {
    const checkDup = await client.query(
      `SELECT 'email' AS campo FROM dashboard_contatos WHERE LOWER(email) = $1
       UNION ALL
       SELECT 'cpf' AS campo FROM dashboard_identidades WHERE cpf_hash = $2`,
      [cleanEmail, cpfHash]
    );

    if (checkDup.rowCount > 0) {
      client.release();
      await auth.recordAudit(pool, {
        identificador: cleanEmail,
        evento: 'REGISTER_DUP_ATTEMPT',
        sucesso: false,
        ip,
        userAgent
      });
      return res.status(400).json({
        success: false,
        error: 'Não foi possível concluir o cadastro com os dados informados. Verifique as informações ou acesse sua conta.'
      });
    }

    await client.query('BEGIN');

    // 1. Usuário
    const userRes = await client.query(
      `INSERT INTO dashboard_usuarios (customer_code, status, role)
       VALUES ($1, 'ativo', 'operador')
       RETURNING id, customer_code, role`,
      [customerCode]
    );
    const userId = userRes.rows[0].id;

    // 2. Identidade (cifrada + blind index)
    await client.query(
      `INSERT INTO dashboard_identidades (user_id, nome, nascimento, cpf_cifrado, cpf_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, cleanNome, data_nascimento || null, Buffer.from(cpfCifrado, 'base64'), cpfHash]
    );

    // 3. Contatos
    await client.query(
      `INSERT INTO dashboard_contatos (user_id, email, telefone)
       VALUES ($1, $2, $3)`,
      [userId, cleanEmail, cleanTelefone || null]
    );

    // 4. Credenciais
    await client.query(
      `INSERT INTO dashboard_credenciais (user_id, password_hash)
       VALUES ($1, $2)`,
      [userId, passwordHash]
    );

    // 5. Consentimentos LGPD
    await client.query(
      `INSERT INTO dashboard_consentimentos (user_id, documento, versao, ip, user_agent)
       VALUES ($1, 'termos_uso', 'v1.0', $2, $3),
              ($1, 'politica_privacidade', 'v1.0', $2, $3)`,
      [userId, ip, userAgent]
    );

    // 6. Sessão automática
    const maxAgeSeconds = 8 * 60 * 60;
    const sessionToken = auth.generateSessionToken();
    const tokenHash = auth.hashSessionToken(sessionToken);

    await client.query(
      `INSERT INTO dashboard_sessoes (id_hash, user_id, ip, user_agent, expira_em)
       VALUES ($1, $2, $3, $4, NOW() + make_interval(secs => $5))`,
      [tokenHash, userId, ip, userAgent, maxAgeSeconds]
    );

    await client.query('COMMIT');
    auth.setSessionCookie(req, res, sessionToken, maxAgeSeconds);

    await auth.recordAudit(pool, {
      userId,
      identificador: cleanEmail,
      evento: 'REGISTER_OK',
      sucesso: true,
      ip,
      userAgent,
      detalhes: { customer_code: customerCode }
    });

    logger.writeLog('info', 'auth', `Usuário criado: ${customerCode}`, {
      role: userRes.rows[0].role,
      ip: logger.maskIp(ip)
    }).catch(() => {});

    res.status(201).json({
      success: true,
      data: {
        id: userId,
        nome: cleanNome,
        email: cleanEmail,
        role: userRes.rows[0].role,
        customer_code: customerCode
      }
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[auth] Erro no cadastro:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao registrar novo usuário.' });
  } finally {
    client.release();
  }
});

// POST /api/v1/auth/logout
app.post('/api/v1/auth/logout', async (req, res) => {
  const cookies = auth.parseCookies(req);
  const token = cookies['__Host-sid'] || cookies['sid'];
  if (token && pool) {
    const tokenHash = auth.hashSessionToken(token);
    await pool.query('UPDATE dashboard_sessoes SET revogado_em = NOW() WHERE id_hash = $1', [tokenHash]).catch(() => {});
  }
  auth.clearSessionCookie(req, res);
  logger.writeLog('info', 'auth', 'Logout', {
    ip: logger.maskIp(req.ip),
    role: req.user?.role || null
  }, req.user?.cliente_id || null).catch(() => {});
  res.json({ success: true, message: 'Sessão encerrada com sucesso.' });
});

// GET /api/v1/auth/me
app.get('/api/v1/auth/me', async (req, res) => {
  const user = await resolveSessionUser(req);
  if (user) {
    return res.json({ success: true, data: user });
  }
  res.status(401).json({ success: false, error: 'Não autenticado' });
});

// Helpers de Autorização RBAC / Isolamento Multi-Tenant
function canAccessInstance(req, targetId) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  if (!req.user.cliente_id || !targetId) return false;
  return String(req.user.cliente_id).trim().toLowerCase() === String(targetId).trim().toLowerCase();
}

// ============================================================================
// ENDPOINTS DE GESTÃO DE USUÁRIOS (Admin only)
// ============================================================================

// GET /api/v1/auth/users - Lista todos os usuários (admin only)
app.get('/api/v1/auth/users', (req, res, next) => {
  console.log('[endpoint-mw] req.user:', req.user ? { role: req.user.role, id: req.user.id } : 'undefined', 'path:', req.originalUrl);
  next();
}, requirePermission('usuarios', 'read'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const res_query = await pool.query(
      `SELECT u.id, u.customer_code, u.status, u.role, u.cliente_id, u.criado_em, u.atualizado_em,
              COALESCE(i.nome, 'Operador') AS nome, c.email, c.telefone, i.nascimento,
              (SELECT MAX(ultimo_uso) FROM dashboard_sessoes WHERE user_id = u.id) AS ultimo_acesso
       FROM dashboard_usuarios u
       LEFT JOIN dashboard_identidades i ON i.user_id = u.id
       LEFT JOIN dashboard_contatos c ON c.user_id = u.id
       ORDER BY u.criado_em DESC`
    );
    res.json({ success: true, data: res_query.rows });
  } catch (err) {
    console.error('[users] Erro ao listar:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao carregar usuários' });
  }
});

// PUT /api/v1/auth/users/:id - Atualiza usuário (admin only)
app.put('/api/v1/auth/users/:id', requirePermission('usuarios', 'update'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const id = req.params.id;
    const { nome, email, telefone, role, cliente_id, ativo, password, data_nascimento } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Atualiza dashboard_usuarios
      await client.query(
        `UPDATE dashboard_usuarios
         SET role = COALESCE($1, role),
             cliente_id = $2,
             status = $3,
             atualizado_em = NOW()
         WHERE id = $4`,
        [role, cliente_id || null, ativo ? 'ativo' : 'bloqueado', id]
      );

      // Atualiza dashboard_identidades (nome, nascimento)
      if (nome || data_nascimento) {
        await client.query(
          `UPDATE dashboard_identidades
           SET nome = COALESCE($1, nome),
               nascimento = COALESCE($2, nascimento),
               atualizado_em = NOW()
           WHERE user_id = $3`,
          [nome, data_nascimento, id]
        );
      }

      // Atualiza dashboard_contatos (email, telefone)
      if (email || telefone !== undefined) {
        await client.query(
          `UPDATE dashboard_contatos
           SET email = COALESCE($1, email),
               telefone = COALESCE($2, telefone),
               atualizado_em = NOW()
           WHERE user_id = $3`,
          [email || null, telefone || null, id]
        );
      }

      // Atualiza senha se fornecida
      if (password && password.length >= 8) {
        const passwordHash = await auth.hashPassword(password);
        await client.query(
          `UPDATE dashboard_credenciais SET password_hash = $1, atualizado_em = NOW() WHERE user_id = $2`,
          [passwordHash, id]
        );
      }

      await client.query('COMMIT');

      await logger.writeLog('info', 'auth', `Usuário atualizado: ${id}`, { id, role, ativo });

      res.json({ success: true, message: 'Usuário atualizado com sucesso' });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[users] Erro ao atualizar:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao atualizar usuário' });
  }
});

// DELETE /api/v1/auth/users/:id - Exclui usuário (admin only)
app.delete('/api/v1/auth/users/:id', requirePermission('usuarios', 'delete'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const id = req.params.id;

    // Impede auto-exclusão
    if (req.user && req.user.id === id) {
      return res.status(400).json({ success: false, error: 'Não é possível excluir a si mesmo' });
    }

    await pool.query('DELETE FROM dashboard_usuarios WHERE id = $1', [id]);

    await logger.writeLog('info', 'auth', `Usuário excluído: ${id}`, { id });

    res.json({ success: true, message: 'Usuário excluído com sucesso' });
  } catch (err) {
    console.error('[users] Erro ao excluir:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao excluir usuário' });
  }
});

// ============================================================================
// ENDPOINTS DE LOGS DO SISTEMA (com cache + SSE)
// ============================================================================

// Monta as condições de filtro compartilhadas por listagem, exportação e stats.
function buildLogConditions(req, query) {
  const conditions = [];
  const values = [];
  let paramIdx = 1;

  // Filtro por tenant (isolamento multi-tenant). Admin pode filtrar por qualquer
  // cliente; os demais só enxergam o próprio.
  const targetClienteId = isAdmin(req) ? (query.cliente_id || null) : req.user.cliente_id;
  if (targetClienteId) {
    conditions.push(`cliente_id = $${paramIdx++}`);
    values.push(targetClienteId);
  }

  if (query.nivel) {
    conditions.push(`nivel = $${paramIdx++}`);
    values.push(query.nivel);
  }

  if (query.origem) {
    conditions.push(`origem = $${paramIdx++}`);
    values.push(query.origem);
  }

  if (query.busca) {
    conditions.push(`(mensagem ILIKE $${paramIdx} OR contexto::text ILIKE $${paramIdx})`);
    values.push(`%${query.busca}%`);
    paramIdx++;
  }

  if (query.inicio) {
    conditions.push(`criado_em >= $${paramIdx++}`);
    values.push(query.inicio);
  }

  if (query.fim) {
    conditions.push(`criado_em <= $${paramIdx++}`);
    values.push(query.fim);
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    values,
    paramIdx
  };
}

function csvField(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

// GET /api/v1/logs - Lista logs com paginação, filtros e cache
app.get('/api/v1/logs', requirePermission('logs', 'read'), async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const {
      nivel,
      origem,
      busca,
      cliente_id,
      page = 1,
      limit = 50,
      use_cache,
      inicio,
      fim
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10)));
    const offset = (pageNum - 1) * limitNum;

    // Cache em memória: atalho apenas para admin, página 1 e sem filtros.
    // (Para os demais tenants a resposta vem do banco, já filtrada.)
    if (use_cache === 'true' && isAdmin(req) && pageNum === 1 && !nivel && !origem && !busca && !cliente_id && !inicio && !fim) {
      const cachedData = logger.getCacheFor({ limit: limitNum, isAdmin: true });
      return res.json({
        success: true,
        data: cachedData,
        cached: true,
        total: cachedData.length,
        page: 1,
        limit: limitNum,
        totalPages: cachedData.length > 0 ? 1 : 0
      });
    }

    const { whereClause, values, paramIdx } = buildLogConditions(req, req.query);
    let nextIdx = paramIdx;

    // Total count
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM system_logs ${whereClause}`,
      values
    );
    const total = countRes.rows[0].total;

    // Data query
    values.push(limitNum, offset);
    const dataRes = await pool.query(
      `SELECT id, nivel, origem, mensagem, contexto, cliente_id, criado_em
       FROM system_logs
       ${whereClause}
       ORDER BY criado_em DESC
       LIMIT $${nextIdx++} OFFSET $${nextIdx}`,
      values
    );

    res.json({
      success: true,
      data: dataRes.rows,
      cached: false,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum)
    });
  } catch (err) {
    console.error('[logs] Erro ao listar logs:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao carregar logs' });
  }
});

// GET /api/v1/logs/export - Exportação CSV server-side (respeita filtros)
app.get('/api/v1/logs/export', requirePermission('logs', 'read'), async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    // Admin exporta mais linhas; tenant fica limitado para não travar o processo.
    const maxLinhas = isAdmin(req) ? 5000 : 1000;
    const { whereClause, values, paramIdx } = buildLogConditions(req, req.query);
    values.push(maxLinhas);

    const result = await pool.query(
      `SELECT criado_em, nivel, origem, mensagem, contexto, cliente_id
       FROM system_logs
       ${whereClause}
       ORDER BY criado_em DESC
       LIMIT $${paramIdx}`,
      values
    );

    const arquivo = `logs_anneia_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${arquivo}"`);
    res.setHeader('Cache-Control', 'no-store');

    res.write('Timestamp,Nivel,Origem,Mensagem,Contexto,Cliente\n');
    for (const row of result.rows) {
      res.write([
        csvField(row.criado_em instanceof Date ? row.criado_em.toISOString() : row.criado_em),
        csvField(row.nivel),
        csvField(row.origem),
        csvField(row.mensagem),
        csvField(JSON.stringify(row.contexto || {})),
        csvField(row.cliente_id)
      ].join(',') + '\n');
    }
    res.end();
  } catch (err) {
    console.error('[logs] Erro ao exportar logs:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Falha ao exportar logs' });
    } else {
      res.end();
    }
  }
});

// DELETE /api/v1/logs/cache - Limpa apenas o cache em memória (não apaga do banco)
app.delete('/api/v1/logs/cache', requirePermission('logs', 'read'), async (req, res) => {
  logger.clearCache();
  await logger.writeLog('info', 'logs', 'Cache em memória da aba de logs limpo', {
    role: req.user?.role || null,
    user_id: req.user?.id || null
  }, req.user?.cliente_id || null);
  res.json({ success: true, message: 'Cache limpo' });
});

// POST /api/v1/logs/ingest - Ingestão de eventos externos (n8n, Evolution, scripts)
// Autenticação por token compartilhado (LOG_INGEST_TOKEN). Desabilitado se o
// token não estiver configurado — nunca expõe um endpoint de escrita aberto.
app.post('/api/v1/logs/ingest', async (req, res) => {
  const tokenEsperado = process.env.LOG_INGEST_TOKEN || '';
  if (!tokenEsperado) {
    return res.status(503).json({ success: false, error: 'Ingestão de logs desabilitada (LOG_INGEST_TOKEN ausente).' });
  }

  const recebido = String(req.headers['x-log-token'] || '');
  const bufRecebido = Buffer.from(recebido);
  const bufEsperado = Buffer.from(tokenEsperado);
  const tokenOk = bufRecebido.length === bufEsperado.length && crypto.timingSafeEqual(bufRecebido, bufEsperado);
  if (!tokenOk) {
    logger.writeLog('warn', 'logs', 'Tentativa de ingestão de log com token inválido', {
      ip: logger.maskIp(req.ip)
    }).catch(() => {});
    return res.status(401).json({ success: false, error: 'Token de ingestão inválido.' });
  }

  const permitido = await checkTestRateLimitRedis(`logs-ingest:${req.ip}`, 120, 60 * 1000);
  if (!permitido) {
    return res.status(429).json({ success: false, error: 'Limite de ingestão atingido. Aguarde.' });
  }

  const { nivel, origem, mensagem, contexto, cliente_id } = req.body || {};
  const nivelLimpo = String(nivel || 'info').toLowerCase();
  const origemLimpa = String(origem || '').trim();
  const mensagemLimpa = String(mensagem || '').trim();

  if (!['debug', 'info', 'warn', 'error', 'critical'].includes(nivelLimpo)) {
    return res.status(400).json({ success: false, error: 'Nível inválido.' });
  }
  if (!/^[a-zA-Z0-9_.-]{2,100}$/.test(origemLimpa)) {
    return res.status(400).json({ success: false, error: 'Origem inválida (2-100 chars: letras, números, hífen, underline, ponto).' });
  }
  if (!mensagemLimpa) {
    return res.status(400).json({ success: false, error: 'Mensagem é obrigatória.' });
  }
  if (contexto !== undefined && (typeof contexto !== 'object' || Array.isArray(contexto))) {
    return res.status(400).json({ success: false, error: 'Contexto deve ser um objeto JSON.' });
  }

  const entry = await logger.writeLog(
    nivelLimpo,
    origemLimpa,
    mensagemLimpa,
    contexto || {},
    cliente_id ? String(cliente_id) : null
  );

  res.status(201).json({ success: true, data: entry });
});

// GET /api/v1/logs/stream - Server-Sent Events para tempo real
app.get('/api/v1/logs/stream', requirePermission('logs', 'read'), (req, res) => {
  logger.streamLogs(req, res, {
    isAdmin: isAdmin(req),
    clienteId: req.user?.cliente_id || null
  });
});
// GET /api/v1/logs/stats - Contadores por nível para badges
app.get('/api/v1/logs/stats', requirePermission('logs', 'read'), async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const { periodo = '24h' } = req.query;
    let interval = '24 hours';
    if (periodo === '1h') interval = '1 hour';
    else if (periodo === '7d') interval = '7 days';
    else if (periodo === '30d') interval = '30 days';

    // Mesmos filtros da listagem (tenant, nível, origem, busca, início/fim)
    const { whereClause, values } = buildLogConditions(req, req.query);
    const periodoCond = `criado_em >= NOW() - INTERVAL '${interval}'`;
    const fullWhere = whereClause
      ? `${whereClause} AND ${periodoCond}`
      : `WHERE ${periodoCond}`;

    const res_query = await pool.query(
      `SELECT nivel, COUNT(*)::int AS count
       FROM system_logs
       ${fullWhere}
       GROUP BY nivel`,
      values
    );

    const stats = { critical: 0, error: 0, warn: 0, info: 0, debug: 0 };
    for (const row of res_query.rows) {
      if (Object.prototype.hasOwnProperty.call(stats, row.nivel)) {
        stats[row.nivel] = row.count;
      }
    }

    res.json({ success: true, data: stats, periodo: interval });
  } catch (err) {
    console.error('[logs] Erro ao buscar stats:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao carregar estatísticas' });
  }
});

// GET /api/v1/logs/origens - Lista origens únicas para filtro
app.get('/api/v1/logs/origens', requirePermission('logs', 'read'), async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const targetClienteId = isAdmin(req) ? req.query.cliente_id : req.user.cliente_id;
    const clienteFilter = targetClienteId ? 'WHERE cliente_id = $1' : '';
    const values = targetClienteId ? [targetClienteId] : [];

    const res_query = await pool.query(
      `SELECT DISTINCT origem FROM system_logs ${clienteFilter} ORDER BY origem`,
      values
    );

    res.json({ success: true, data: res_query.rows.map(r => r.origem) });
  } catch (err) {
    console.error('[logs] Erro ao buscar origens:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao carregar origens' });
  }
});

// POST /api/v1/logs/limpar - Limpeza manual de logs antigos (admin only)
app.post('/api/v1/logs/limpar', requirePermission('logs', 'delete'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores podem limpar logs' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const { dias = 90 } = req.body;
    const diasNum = Math.max(1, parseInt(dias, 10));

    const result = await pool.query('SELECT fn_limpar_logs_antigos($1) AS result', [diasNum]);
    const data = result.rows[0].result;

    // Limpa cache em memória também
    logger.pruneCache(diasNum);

    await logger.writeLog('info', 'system', `Limpeza de logs executada: ${data.removidos} entradas removidas (retenção ${diasNum} dias)`, { dias: diasNum, removidos: data.removidos });

    res.json({ success: true, data });
  } catch (err) {
    console.error('[logs] Erro ao limpar logs:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao limpar logs' });
  }
});

// ============================================================================
// ENDPOINTS DE PERMISSÕES (RBAC)
// ============================================================================

// GET /api/v1/permissoes/matrix - Matriz de permissões efetivas do usuário
app.get('/api/v1/permissoes/matrix', async (req, res) => {
  const user = await resolveSessionUser(req);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Não autenticado' });
  }

  const effectiveUser = user;

  // Se admin, retorna todas as permissões possíveis
  if (effectiveUser.role === 'admin') {
    const recursos = ['instances', 'financeiro', 'modelos', 'conhecimento', 'logs', 'usuarios', 'settings'];
    const acoes = ['create', 'read', 'update', 'delete', 'execute'];
    const matrix = {};
    for (const recurso of recursos) {
      matrix[recurso] = {};
      for (const acao of acoes) {
        matrix[recurso][acao] = true;
      }
    }
    return res.json({ success: true, data: matrix, role: 'admin', isAdmin: true });
  }

  // Para outros roles, consulta cache/banco
  if (!permissoesCacheLoaded) {
    await loadPermissoesCache();
  }

  const roleMap = permissoesCache.get(effectiveUser.role) || new Map();
  const recursos = ['instances', 'financeiro', 'modelos', 'conhecimento', 'logs', 'usuarios', 'settings'];
  const acoes = ['create', 'read', 'update', 'delete', 'execute'];
  const matrix = {};

  for (const recurso of recursos) {
    matrix[recurso] = {};
    const recursoPerms = roleMap.get(recurso) || new Set();
    for (const acao of acoes) {
      matrix[recurso][acao] = recursoPerms.has(acao);
    }
  }

  res.json({ success: true, data: matrix, role: effectiveUser.role, isAdmin: false });
});

// GET /api/v1/permissoes/list - Lista todas as permissões cadastradas (admin only)
app.get('/api/v1/permissoes/list', requirePermission('usuarios', 'read'), async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const res_query = await pool.query(
      'SELECT id, role, recurso, acao, permitido FROM dashboard_permissoes ORDER BY role, recurso, acao'
    );
    res.json({ success: true, data: res_query.rows });
  } catch (err) {
    console.error('[permissoes] Erro ao listar:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao carregar permissões' });
  }
});

// POST /api/v1/permissoes - Cria/atualiza permissão (admin only)
app.post('/api/v1/permissoes', requirePermission('usuarios', 'create'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const { role, recurso, acao, permitido = true } = req.body;

    if (!role || !recurso || !acao) {
      return res.status(400).json({ success: false, error: 'role, recurso e acao são obrigatórios' });
    }

    if (!['admin', 'operador', 'visualizador'].includes(role)) {
      return res.status(400).json({ success: false, error: 'Role inválida' });
    }

    if (!['create', 'read', 'update', 'delete', 'execute'].includes(acao)) {
      return res.status(400).json({ success: false, error: 'Ação inválida' });
    }

    const result = await pool.query(
      `INSERT INTO dashboard_permissoes (role, recurso, acao, permitido)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (role, recurso, acao) DO UPDATE SET permitido = EXCLUDED.permitido
       RETURNING *`,
      [role, recurso, acao, permitido]
    );

    // Invalida cache para recarregar
    permissoesCacheLoaded = false;
    await loadPermissoesCache();

    await logger.writeLog('info', 'auth', `Permissão atualizada: ${role}.${recurso}.${acao} = ${permitido}`, { role, recurso, acao, permitido });

    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('[permissoes] Erro ao salvar:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao salvar permissão' });
  }
});

// DELETE /api/v1/permissoes/:id - Remove permissão (admin only)
app.delete('/api/v1/permissoes/:id', requirePermission('usuarios', 'delete'), async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'Apenas administradores' });
  if (!pool) return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });

  try {
    const id = parseInt(req.params.id, 10);
    await pool.query('DELETE FROM dashboard_permissoes WHERE id = $1', [id]);

    permissoesCacheLoaded = false;
    await loadPermissoesCache();

    await logger.writeLog('info', 'auth', `Permissão removida: ID ${id}`, { id });

    res.json({ success: true, message: 'Permissão removida' });
  } catch (err) {
    console.error('[permissoes] Erro ao remover:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao remover permissão' });
  }
});

// Helpers de Autorização RBAC / Isolamento Multi-Tenant
function canAccessInstance(req, targetId) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  if (!req.user.cliente_id || !targetId) return false;
  return String(req.user.cliente_id).trim().toLowerCase() === String(targetId).trim().toLowerCase();
}

// ============================================================================
// RBAC GRANULAR - Matriz de Permissões por Role/Recurso/Ação
// ============================================================================

// Cache em memória das permissões (recarregado periodicamente)
let permissoesCache = new Map();  // role -> Map<recurso, Set<acao>>
let permissoesCacheLoaded = false;

async function loadPermissoesCache() {
  if (!pool) return;
  try {
    const res = await pool.query('SELECT role, recurso, acao, permitido FROM dashboard_permissoes WHERE permitido = true');
    permissoesCache.clear();
    for (const row of res.rows) {
      if (!permissoesCache.has(row.role)) {
        permissoesCache.set(row.role, new Map());
      }
      const roleMap = permissoesCache.get(row.role);
      if (!roleMap.has(row.recurso)) {
        roleMap.set(row.recurso, new Set());
      }
      roleMap.get(row.recurso).add(row.acao);
    }
    permissoesCacheLoaded = true;
    console.log('[rbac] Cache de permissões carregado:', permissoesCache.size, 'roles');
  } catch (err) {
    console.error('[rbac] Erro ao carregar permissões:', err.message);
  }
}

// Verifica se usuário tem permissão para recurso/ação
function canAccessResource(user, recurso, acao) {
  if (!user) return false;
  if (user.role === 'admin') return true;  // Admin tem acesso total (wildcard *)
  if (user.role === 'servico') return recurso === 'logs' && (acao === 'read' || acao === 'create');

  // Se cache não carregado, tenta carregar (fallback para defaults conservadores)
  if (!permissoesCacheLoaded) {
    // Defaults conservadores baseados no seed do init.sql
    const defaults = {
      operador: {
        instances: new Set(['read', 'update', 'execute']),
        financeiro: new Set(['read']),
        modelos: new Set(['read']),
        conhecimento: new Set(['read', 'create', 'update']),
        logs: new Set(['read'])
      },
      visualizador: {
        instances: new Set(['read']),
        financeiro: new Set(['read']),
        modelos: new Set(['read']),
        conhecimento: new Set(['read']),
        logs: new Set(['read'])
      }
    };
    const roleDefaults = defaults[user.role];
    if (!roleDefaults) return false;
    const recursoPerms = roleDefaults[recurso];
    return recursoPerms ? recursoPerms.has(acao) : false;
  }

  const roleMap = permissoesCache.get(user.role);
  if (!roleMap) return false;

  // Verifica wildcard * para admin (já tratado acima) ou recurso específico
  const recursoPerms = roleMap.get(recurso) || roleMap.get('*');
  if (!recursoPerms) return false;

  return recursoPerms.has(acao) || recursoPerms.has('*');
}

// Middleware factory para proteger rotas com permissão específica
function requirePermission(recurso, acao) {
  return (req, res, next) => {
    if (!canAccessResource(req.user, recurso, acao)) {
      return res.status(403).json({
        success: false,
        error: `Permissão negada: ${recurso}.${acao} (role: ${req.user?.role})`
      });
    }
    next();
  };
}

// Métricas da VPS: cache de 5s por processo com promise em voo compartilhada.
// O guard admin-only vem antes do handler; o handler sempre responde 200.
const cacheMetricas = criarCacheMetricas(coletarMetricas);

app.get('/api/v1/metrics', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const metricas = await cacheMetricas.obter();
  res.status(200).json(metricas);
});

// Carrega permissões na inicialização
loadPermissoesCache().catch(() => {});

// Recarrega permissões a cada 5 minutos
setInterval(loadPermissoesCache, 5 * 60 * 1000);

// 1. Listar Instâncias e Clientes
app.get('/api/v1/instances', async (req, res) => {
  try {
    let dbClients = [];
    if (pool) {
      const clientRes = await pool.query('SELECT * FROM clientes ORDER BY criado_em DESC');
      dbClients = clientRes.rows;
    }

    // Busca instâncias ativas na Evolution API
    const evoRes = await evolutionFetch('/instance/fetchInstances');
    const evoInstances = Array.isArray(evoRes.data) ? evoRes.data : [];

    // Mapeamento das instâncias por nome
    const evoMap = new Map();
    evoInstances.forEach((inst) => {
      const name = inst.name || inst.instance?.name || inst.instanceName;
      if (name) evoMap.set(name, inst);
    });

    // Mescla dados do banco com status em tempo real da Evolution
    let merged = dbClients.map((c) => {
      const evo = evoMap.get(c.id);
      let status = 'close';
      let profilePicUrl = null;
      let ownerJid = null;

      if (evo) {
        status = evo.connectionStatus || evo.instance?.status || evo.status || 'close';
        profilePicUrl = evo.profilePicUrl || evo.instance?.profilePicUrl || null;
        ownerJid = evo.ownerJid || evo.instance?.ownerJid || null;
        evoMap.delete(c.id);
      }

      return {
        id: c.id,
        nome: c.nome,
        telefone: c.telefone || (ownerJid ? ownerJid.split('@')[0] : ''),
        email: c.email,
        ativo: c.ativo,
        configuracoes: c.configuracoes || {},
        historico_telefones: Array.isArray(c.historico_telefones) ? c.historico_telefones : [],
        status,
        profilePicUrl,
        criado_em: c.criado_em,
        atualizado_em: c.atualizado_em
      };
    });

    // Se houver instâncias na Evolution API mas não no banco (apenas visíveis ao admin)
    if (isAdmin(req)) {
      for (const [name, evo] of evoMap.entries()) {
        merged.push({
          id: name,
          nome: name,
          telefone: evo.ownerJid ? evo.ownerJid.split('@')[0] : '',
          email: '',
          ativo: true,
          configuracoes: {},
          historico_telefones: [],
          status: evo.connectionStatus || evo.instance?.status || evo.status || 'close',
          profilePicUrl: evo.profilePicUrl || evo.instance?.profilePicUrl || null,
          criado_em: evo.createdAt || new Date().toISOString(),
          atualizado_em: evo.updatedAt || new Date().toISOString(),
          aviso: 'Instância encontrada apenas na Evolution API'
        });
      }
    } else {
      // Isolamento multi-tenant: operador enxerga estritamente seu próprio inquilino
      merged = merged.filter(c => c.id && String(c.id).toLowerCase() === String(req.user.cliente_id).toLowerCase());
    }

    res.json({ success: true, data: merged });
  } catch (err) {
    console.error('[api] Erro ao listar instâncias:', err);
    res.status(500).json({ success: false, error: 'Falha ao carregar lista de instâncias' });
  }
});

// 2. Criar Nova Instância e Cliente
app.post('/api/v1/instances', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  try {
    const { id, nome, telefone, email, settings = {} } = req.body;

    if (!id || !nome) {
      return res.status(400).json({ success: false, error: 'ID da instância e Nome são obrigatórios' });
    }

    // Higieniza ID (apenas letras, números, traços e underscores)
    const cleanId = id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');

    // 1. Cria na Evolution API
    const createRes = await evolutionFetch('/instance/create', {
      method: 'POST',
      body: JSON.stringify({
        instanceName: cleanId,
        integration: 'WHATSAPP-BAILEYS',
        qrcode: true,
        number: telefone ? telefone.replace(/\D/g, '') : undefined
      })
    });

    if (!createRes.ok && createRes.status !== 403) {
      const msg = createRes.data?.response?.message?.[0] || createRes.data?.error || 'Erro ao criar na Evolution API';
      return res.status(createRes.status).json({ success: false, error: msg });
    }

    // 2. Aplica configurações iniciais na Evolution API se fornecidas
    const defaultSettings = {
      rejectCall: settings.rejectCall ?? false,
      msgCall: settings.msgCall ?? '',
      groupsIgnore: settings.groupsIgnore ?? true,
      alwaysOnline: settings.alwaysOnline ?? false,
      readMessages: settings.readMessages ?? false,
      readStatus: settings.readStatus ?? false,
      syncFullHistory: settings.syncFullHistory ?? false
    };

    await evolutionFetch(`/settings/set/${cleanId}`, {
      method: 'POST',
      body: JSON.stringify(defaultSettings)
    });

    // 3. Salva no banco de dados
    if (pool) {
      const initialHistory = telefone ? [{
        telefone: telefone.trim(),
        data: new Date().toISOString(),
        motivo: 'Número inicial cadastrado'
      }] : [];

      await pool.query(
        `INSERT INTO clientes (id, nome, telefone, email, configuracoes, historico_telefones, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (id) DO UPDATE
         SET nome = EXCLUDED.nome, telefone = EXCLUDED.telefone, email = EXCLUDED.email,
             configuracoes = EXCLUDED.configuracoes, atualizado_em = NOW()`,
        [cleanId, nome.trim(), telefone ? telefone.trim() : null, email ? email.trim() : null, JSON.stringify(defaultSettings), JSON.stringify(initialHistory)]
      );
    }

    res.status(201).json({
      success: true,
      data: {
        id: cleanId,
        nome: nome.trim(),
        telefone,
        email,
        settings: defaultSettings
      }
    });
    logger.writeLog('info', 'instances', `Instância criada: ${cleanId}`, {
      instancia: cleanId,
      com_telefone: Boolean(telefone)
    }, cleanId).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao criar instância:', err);
    res.status(500).json({ success: false, error: 'Falha interna ao criar instância' });
  }
});

// 3. Atualizar Dados do Cliente / Instância (Ficha)
app.put('/api/v1/instances/:id', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const { nome, email, telefone, ativo, motivoTroca } = req.body;

    if (!nome || typeof nome !== 'string' || !nome.trim()) {
      return res.status(400).json({ success: false, error: 'Nome do cliente é obrigatório' });
    }

    if (!pool) {
      return res.status(503).json({ success: false, error: 'Banco de dados não conectado' });
    }

    const currentClientRes = await pool.query('SELECT * FROM clientes WHERE id = $1', [id]);
    if (currentClientRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Instância ou cliente não encontrado' });
    }

    const currentClient = currentClientRes.rows[0];
    const cleanNome = nome.trim();
    const cleanEmail = email ? email.trim() : null;
    const cleanTelefone = telefone ? String(telefone).trim() : null;
    const isAtivo = ativo !== undefined ? Boolean(ativo) : currentClient.ativo;

    let historico = Array.isArray(currentClient.historico_telefones) ? [...currentClient.historico_telefones] : [];

    // Se o telefone foi alterado ou novo telefone informado
    const currentTelDigits = (currentClient.telefone || '').replace(/\D/g, '');
    const newTelDigits = (cleanTelefone || '').replace(/\D/g, '');

    if (newTelDigits && newTelDigits !== currentTelDigits) {
      historico.push({
        telefone: cleanTelefone,
        telefone_anterior: currentClient.telefone || null,
        data: new Date().toISOString(),
        motivo: motivoTroca || 'Alteração cadastral de número'
      });
    }

    const updateRes = await pool.query(
      `UPDATE clientes
       SET nome = $1, email = $2, telefone = $3, ativo = $4, historico_telefones = $5, atualizado_em = NOW()
       WHERE id = $6
       RETURNING *`,
      [cleanNome, cleanEmail, cleanTelefone, isAtivo, JSON.stringify(historico), id]
    );

    res.json({
      success: true,
      data: updateRes.rows[0]
    });
    logger.writeLog('info', 'instances', `Cliente atualizado: ${id}`, {
      instancia: id,
      ativo: isAtivo,
      telefone_alterado: newTelDigits && newTelDigits !== currentTelDigits
    }, id).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao atualizar cliente:', err);
    res.status(500).json({ success: false, error: 'Falha ao atualizar dados do cliente' });
  }
});

// 4. Conectar WhatsApp (Pairing Code ou QR Code) - Aceita POST (recomendado/seguro) e GET (legado)
app.all('/api/v1/instances/:id/connect', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Método não permitido' });
  }
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const number = req.body?.number || req.query?.number;

    let cleanNumber = null;
    const endpoint = `/instance/connect/${encodeURIComponent(id)}`;

    if (number) {
      cleanNumber = normalizePhoneNumber(number);
      if (!cleanNumber || cleanNumber.length < 10) {
        return res.status(400).json({ success: false, error: 'Número de telefone inválido. Informe com DDD e país.' });
      }
    }

    let dados;

    if (cleanNumber) {
      // Single-flight: a única chamada com o parâmetro number fica dentro de
      // obterOuCriarCodigo; requisições paralelas compartilham a promessa e
      // recebem o mesmo código até o TTL expirar.
      let primeiraResposta = null;
      let entrada;
      try {
        entrada = await obterOuCriarCodigo(id, async () => {
          const evoRes = await evolutionFetch(`${endpoint}?number=${cleanNumber}`);
          primeiraResposta = evoRes;
          if (!evoRes.ok) {
            const erro = new Error(extractEvoError(evoRes.data, 'Falha ao solicitar conexão ao WhatsApp'));
            erro.status = evoRes.status;
            throw erro;
          }
          return evoRes.data?.pairingCode || null;
        });
      } catch (err) {
        if (!err.status) throw err;
        const msg = err.message;
        const isAlreadyConnected = msg.toLowerCase().includes('already connected') || msg.toLowerCase().includes('conectada');
        return res.status(err.status).json({
          success: false,
          error: isAlreadyConnected ? 'Instância já está conectada ao WhatsApp.' : msg
        });
      }

      if (entrada.code) {
        dados = { pairingCode: entrada.code, expiresAt: entrada.expiresAt, validade_ms: entrada.validade_ms };
      } else {
        // Sem código na primeira resposta: repetir a chamada com number faria
        // o Baileys gerar outro código. Espera pelo estado (até 4 consultas,
        // 1,2 s entre elas) e faz uma única leitura sem number quando sai de
        // "close".
        let estado = 'close';
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          const pollRes = await evolutionFetch(`/instance/connectionState/${encodeURIComponent(id)}`);
          if (!pollRes.ok) continue;
          estado = pollRes.data?.instance?.state || pollRes.data?.state || 'close';
          if (estado !== 'close') break;
        }

        const leitura = estado !== 'close' ? await evolutionFetch(endpoint) : null;
        const primeira = primeiraResposta?.data || {};
        const finais = leitura?.ok ? leitura.data : {};
        const pairingCode = finais.pairingCode || primeira.pairingCode || null;

        if (pairingCode) {
          const entradaFinal = guardarCodigo(id, pairingCode);
          dados = { pairingCode, expiresAt: entradaFinal.expiresAt, validade_ms: entradaFinal.validade_ms };
        } else {
          dados = {
            pairingCode: null,
            base64: finais.base64 || finais.qrcode?.base64 || primeira.base64 || primeira.qrcode?.base64 || null,
            code: finais.code || finais.qrcode?.code || primeira.code || primeira.qrcode?.code || null,
            count: finais.count || primeira.count || 1
          };
        }
      }
    } else {
      // QR (sem number): mantém o laço de consultas ao próprio /connect — o
      // Baileys publica o QR de forma assíncrona e a Evolution devolve o QR em
      // cache quando a instância já está "connecting" (sem abrir novo socket).
      let evoRes = await evolutionFetch(endpoint);

      if (!evoRes.ok) {
        const msg = extractEvoError(evoRes.data, 'Falha ao solicitar conexão ao WhatsApp');
        const isAlreadyConnected = msg.toLowerCase().includes('already connected') || msg.toLowerCase().includes('conectada');
        return res.status(evoRes.status).json({
          success: false,
          error: isAlreadyConnected ? 'Instância já está conectada ao WhatsApp.' : msg
        });
      }

      let base64 = evoRes.data?.base64 || evoRes.data?.qrcode?.base64 || null;
      let code = evoRes.data?.code || evoRes.data?.qrcode?.code || null;
      let pairingCode = evoRes.data?.pairingCode || null;

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        if (base64 || code) break;
        await new Promise((resolve) => setTimeout(resolve, 1200));

        const pollRes = await evolutionFetch(endpoint);
        if (!pollRes.ok) continue;
        evoRes = pollRes;
        pairingCode = evoRes.data?.pairingCode || pairingCode;
        base64 = evoRes.data?.base64 || evoRes.data?.qrcode?.base64 || base64;
        code = evoRes.data?.code || evoRes.data?.qrcode?.code || code;
      }

      dados = { pairingCode, base64, code, count: evoRes.data?.count || 1 };
    }

    res.json({ success: true, data: dados });
    logger.writeLog('info', 'instances', `Conexão solicitada: ${id}`, {
      instancia: id,
      modo: dados.pairingCode ? 'pairing_code' : 'qrcode',
      tem_qrcode: Boolean(dados.base64)
    }, id).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao conectar instância:', err);
    res.status(500).json({ success: false, error: 'Falha ao solicitar conexão' });
  }
});

// 4. Status de Conexão em Tempo Real
app.get('/api/v1/instances/:id/status', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const evoRes = await evolutionFetch(`/instance/connectionState/${encodeURIComponent(id)}`);

    const state = evoRes.data?.instance?.state || evoRes.data?.state || 'close';
    if (state === 'open') limparCodigo(id);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, state });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Falha ao verificar status' });
  }
});

// 5. Consultar Configurações (Settings)
app.get('/api/v1/instances/:id/settings', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const evoRes = await evolutionFetch(`/settings/find/${encodeURIComponent(id)}`);

    let settings = null;
    if (evoRes.ok && evoRes.data?.settings) {
      settings = evoRes.data.settings;
    } else if (pool) {
      // Fallback para o cache do banco
      const r = await pool.query('SELECT configuracoes FROM clientes WHERE id = $1', [id]);
      if (r.rows.length > 0) settings = r.rows[0].configuracoes;
    }

    res.json({
      success: true,
      settings: settings || {
        rejectCall: false,
        msgCall: '',
        groupsIgnore: true,
        alwaysOnline: false,
        readMessages: false,
        readStatus: false,
        syncFullHistory: false
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Falha ao buscar configurações' });
  }
});

// 6. Atualizar Configurações (Settings)
app.post('/api/v1/instances/:id/settings', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const {
      rejectCall = false,
      msgCall = '',
      groupsIgnore = true,
      alwaysOnline = false,
      readMessages = false,
      readStatus = false,
      syncFullHistory = false
    } = req.body;

    const payload = {
      rejectCall: Boolean(rejectCall),
      msgCall: String(msgCall || ''),
      groupsIgnore: Boolean(groupsIgnore),
      alwaysOnline: Boolean(alwaysOnline),
      readMessages: Boolean(readMessages),
      readStatus: Boolean(readStatus),
      syncFullHistory: Boolean(syncFullHistory)
    };

    // Atualiza na Evolution API
    const evoRes = await evolutionFetch(`/settings/set/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    // Salva no banco de dados local
    if (pool) {
      await pool.query(
        'UPDATE clientes SET configuracoes = $1, atualizado_em = NOW() WHERE id = $2',
        [JSON.stringify(payload), id]
      );
    }

    if (!evoRes.ok) {
      console.warn('[settings] Evolution retornou aviso:', evoRes.data);
    }

    res.json({ success: true, settings: payload });
    logger.writeLog('info', 'instances', `Configurações atualizadas: ${id}`, {
      instancia: id,
      evolution_ok: evoRes.ok
    }, id).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao salvar configurações:', err);
    res.status(500).json({ success: false, error: 'Falha ao salvar configurações' });
  }
});

// 6b. Consultar Prompt do Agente (persona/role/playbook)
app.get('/api/v1/instances/:id/prompt', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado ao prompt desta instância.' });
  }
  try {
    if (!pool) {
      return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });
    }
    const r = await pool.query('SELECT * FROM prompt_config WHERE id = $1', [id]);
    if (r.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Prompt não configurado para este cliente' });
    }
    res.json({ success: true, prompt: r.rows[0] });
  } catch (err) {
    console.error('[api] Erro ao buscar prompt:', err);
    res.status(500).json({ success: false, error: 'Falha ao buscar prompt' });
  }
});

// 6c. Salvar Prompt do Agente (upsert idempotente)
app.put('/api/v1/instances/:id/prompt', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado para alterar prompt desta instância.' });
  }
  try {
    const {
      identity = '',
      role = '',
      personality = '',
      playbook = '',
      tools = '',
      locale = 'pt-BR',
      escalation_channel = '',
      escalation_target = '',
      escalation_policy = '',
      system_prompt = '',
      fatiamento_override = ''
    } = req.body;

    const prompt = {
      identity: String(identity || ''),
      role: String(role || ''),
      personality: String(personality || ''),
      playbook: String(playbook || ''),
      tools: String(tools || ''),
      locale: String(locale || 'pt-BR'),
      escalation_channel: String(escalation_channel || ''),
      escalation_target: String(escalation_target || ''),
      escalation_policy: String(escalation_policy || ''),
      system_prompt: String(system_prompt || ''),
      fatiamento_override: String(fatiamento_override || '')
    };

    const r = await pool.query(
      `INSERT INTO prompt_config (
         id, identity, role, personality, playbook, tools, locale,
         escalation_channel, escalation_target, escalation_policy,
         system_prompt, fatiamento_override, atualizado_em
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, NOW())
       ON CONFLICT (id) DO UPDATE SET
         identity = EXCLUDED.identity,
         role = EXCLUDED.role,
         personality = EXCLUDED.personality,
         playbook = EXCLUDED.playbook,
         tools = EXCLUDED.tools,
         locale = EXCLUDED.locale,
         escalation_channel = EXCLUDED.escalation_channel,
         escalation_target = EXCLUDED.escalation_target,
         escalation_policy = EXCLUDED.escalation_policy,
         system_prompt = EXCLUDED.system_prompt,
         fatiamento_override = EXCLUDED.fatiamento_override,
         atualizado_em = NOW()
       RETURNING *`,
      [
        id,
        prompt.identity,
        prompt.role,
        prompt.personality,
        prompt.playbook,
        prompt.tools,
        prompt.locale,
        prompt.escalation_channel,
        prompt.escalation_target,
        prompt.escalation_policy,
        prompt.system_prompt,
        prompt.fatiamento_override
      ]
    );

    res.json({ success: true, prompt: r.rows[0] });
    logger.writeLog('info', 'instances', `Prompt do agente salvo: ${id}`, { instancia: id }, id).catch(() => {});
  } catch (err) {
    // 23503 = foreign_key_violation: cliente não existe em `clientes`
    if (err.code === '23503') {
      return res.status(404).json({ success: false, error: 'Cliente não encontrado para este ID' });
    }
    console.error('[api] Erro ao salvar prompt:', err);
    res.status(500).json({ success: false, error: 'Falha ao salvar prompt' });
  }
});

// 7. Reiniciar Instância
app.post('/api/v1/instances/:id/restart', async (req, res) => {
  const { id } = req.params;
  if (!canAccessInstance(req, id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado a esta instância.' });
  }
  try {
    const evoRes = await evolutionFetch(`/instance/restart/${encodeURIComponent(id)}`, {
      method: 'POST'
    });

    if (evoRes.ok) limparCodigo(id);
    res.json({ success: evoRes.ok, data: evoRes.data });
    logger.writeLog(evoRes.ok ? 'info' : 'warn', 'instances', `Reinício solicitado: ${id}`, {
      instancia: id,
      evolution_ok: evoRes.ok,
      evolution_status: evoRes.status
    }, id).catch(() => {});
  } catch (err) {
    res.status(500).json({ success: false, error: 'Falha ao reiniciar instância' });
  }
});

// 8. Excluir Instância e Cliente
app.delete('/api/v1/instances/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  try {
    const { id } = req.params;

    // Remove na Evolution API
    await evolutionFetch(`/instance/delete/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });

    // Remove no banco de dados
    if (pool) {
      await pool.query('DELETE FROM clientes WHERE id = $1', [id]);
    }

    res.json({ success: true, message: `Instância ${id} removida com sucesso.` });
    logger.writeLog('warn', 'instances', `Instância excluída: ${id}`, { instancia: id }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao excluir instância:', err);
    res.status(500).json({ success: false, error: 'Falha ao excluir instância' });
  }
});

function resolvePeriodRange(query) {
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const periodo = String(query.periodo || '').trim().toLowerCase();
  const inicio = String(query.inicio || query.data_inicio || '').trim();
  const fim = String(query.fim || query.data_fim || '').trim();

  if (inicio || fim) {
    if (!dateRegex.test(inicio) || !dateRegex.test(fim)) {
      throw new Error('Formato de data inválido. Utilize YYYY-MM-DD.');
    }
    const dInicio = new Date(`${inicio}T00:00:00-03:00`);
    const dFim = new Date(`${fim}T23:59:59.999-03:00`);
    if (isNaN(dInicio.getTime()) || isNaN(dFim.getTime()) || dInicio > dFim) {
      throw new Error('Intervalo de datas inválido.');
    }
    const diffMs = dFim.getTime() - dInicio.getTime();
    const dPrevFim = new Date(dInicio.getTime() - 1);
    const dPrevInicio = new Date(dPrevFim.getTime() - diffMs);
    return {
      tipo: 'custom',
      inicio: dInicio,
      fim: dFim,
      prevInicio: dPrevInicio,
      prevFim: dPrevFim,
      labelInicio: inicio,
      labelFim: fim
    };
  }

  if (periodo === 'mes_atual' || (!query.dias && !periodo)) {
    const now = new Date();
    const dInicio = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const dFim = new Date(now.getTime());
    const dPrevInicio = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    const dPrevFim = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return {
      tipo: 'mes_atual',
      inicio: dInicio,
      fim: dFim,
      prevInicio: dPrevInicio,
      prevFim: dPrevFim,
      labelInicio: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`,
      labelFim: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    };
  }

  const rawDias = parseInt(query.dias || '30', 10);
  const dias = [7, 30, 90].includes(rawDias) ? rawDias : 30;
  const now = new Date();
  const dInicio = new Date(now.getTime() - dias * 24 * 60 * 60 * 1000);
  const dPrevInicio = new Date(now.getTime() - 2 * dias * 24 * 60 * 60 * 1000);
  return {
    tipo: 'dias',
    dias,
    inicio: dInicio,
    fim: now,
    prevInicio: dPrevInicio,
    prevFim: dInicio,
    labelInicio: dInicio.toISOString().slice(0, 10),
    labelFim: now.toISOString().slice(0, 10)
  };
}

// 9. Relatório Financeiro (Custo e Consumo de Tokens - Enxuto com Offloading)
app.get('/api/v1/financeiro', async (req, res) => {
  if (!pool) {
    return res.status(503).json({ success: false, error: 'Banco de dados indisponível' });
  }
  let gatewayFalhou = false;

  try {
    let range;
    try {
      range = resolvePeriodRange(req.query);
    } catch (valErr) {
      return res.status(400).json({ success: false, error: valErr.message });
    }

    let targetClienteId = null;
    if (isAdmin(req)) {
      if (req.query.cliente_id && req.query.cliente_id !== 'all') {
        targetClienteId = String(req.query.cliente_id).trim();
      }
    } else {
      if (req.query.cliente_id && String(req.query.cliente_id).trim() !== String(req.user.cliente_id).trim()) {
        return res.status(403).json({ success: false, error: 'Acesso negado ao relatório financeiro deste cliente.' });
      }
      targetClienteId = req.user.cliente_id;
    }
    if (!isAdmin(req) && !targetClienteId) return res.status(403).json({ success: false, error: 'Acesso negado ao relatório financeiro.' });

    if (!pool || !gatewayPool) {
      return res.status(503).json({ success: false, error: 'Dados financeiros indisponíveis' });
    }

    const clienteFiltro = targetClienteId ? targetClienteId : null;
    const limites = [range.inicio, range.fim, clienteFiltro];
    const limitesAnteriores = [range.prevInicio, range.prevFim, clienteFiltro];

    // startTime já é timestamp without time zone em UTC: to_char sem conversão
    // de fuso mantém o sufixo Z honesto e evita que o pg produza Date local.
    const gatewaySql = `SELECT "request_id", COALESCE("end_user", '') AS end_user, "model",
  "spend", "prompt_tokens", "completion_tokens", "total_tokens",
  to_char("startTime", 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ocorrido_em
  FROM "LiteLLM_SpendLogs"
  WHERE "startTime" >= ($1::timestamptz AT TIME ZONE 'UTC')
    AND "endTime" < ($2::timestamptz AT TIME ZONE 'UTC')
    AND ($3::text IS NULL OR "end_user" = $3)`;

    const usoSql = `SELECT u.cliente_id, COALESCE(c.nome, u.cliente_id) AS nome, u.provedor, u.modelo,
       u.custo_usd, u.total_tokens, u.prompt_tokens, u.completion_tokens,
       u.cached_tokens, u.request_id, u.criado_em
FROM uso_tokens u LEFT JOIN clientes c ON c.id = u.cliente_id
WHERE u.criado_em >= $1 AND u.criado_em <= $2
  AND ($3::text IS NULL OR u.cliente_id = $3)`;

    const consultarGateway = (params) =>
      gatewayPool.query(gatewaySql, params).catch((err) => { gatewayFalhou = true; throw err; });

    const [gatewayAtualRes, gatewayAnteriorRes, legacyAtualRes, legacyAnteriorRes, clientesRes] = await Promise.all([
      consultarGateway(limites),
      consultarGateway(limitesAnteriores),
      pool.query(usoSql, limites),
      pool.query(usoSql, limitesAnteriores),
      pool.query('SELECT id, nome FROM clientes')
    ]);

    const atual = mesclarLinhasUso(
      legacyAtualRes.rows.map(normalizarLinhaUsoTokens),
      gatewayAtualRes.rows.map(normalizarLinhaSpendLog)
    );
    const anterior = mesclarLinhasUso(
      legacyAnteriorRes.rows.map(normalizarLinhaUsoTokens),
      gatewayAnteriorRes.rows.map(normalizarLinhaSpendLog)
    );

    const dados = construirDadosFinanceiro({
      atual,
      anterior,
      clientes: clientesRes.rows,
      inicio: range.inicio,
      fim: range.fim,
      prevInicio: range.prevInicio,
      prevFim: range.prevFim
    });

    res.json({
      success: true,
      data: {
        tipo_periodo: range.tipo,
        inicio: range.labelInicio,
        fim: range.labelFim,
        gerado_em: new Date().toISOString(),
        ...dados
      }
    });
  } catch (err) {
    console.error('[api] Erro ao carregar dados financeiros:', err.message);
    if (gatewayFalhou || !gatewayPool) {
      return res.status(503).json({ success: false, error: 'Dados financeiros indisponíveis' });
    }
    return res.status(500).json({ success: false, error: 'Falha ao processar dados financeiros' });
  }
});

// -----------------------------------------------------------------------------
// ROTAS DE GESTÃO E TESTE DE MODELOS (/api/v1/modelos)
// -----------------------------------------------------------------------------

// Rate limit Redis-backed para testes de modelo (máx 10 testes por minuto por IP)
async function checkTestRateLimitRedis(key, maxRequests = 10, windowMs = 60 * 1000) {
  if (!redisRateLimit) return true; // sem Redis, fail-open (rate limit em memória do processo)
  const now = Date.now();
  const windowStart = now - windowMs;
  const redisKey = `ratelimit:${key}`;

  try {
    const multi = redisRateLimit.multi();
    multi.zremrangebyscore(redisKey, 0, windowStart);
    multi.zcard(redisKey);
    multi.zadd(redisKey, now, `${now}-${Math.random()}`);
    multi.expire(redisKey, Math.ceil(windowMs / 1000) + 1);
    const results = await multi.exec();

    const currentCount = results[1][1];
    return currentCount < maxRequests;
  } catch (err) {
    console.error('[rate-limit] Erro ao verificar rate limit Redis:', err.message);
    // Fail-open: permitir requisição se Redis indisponível
    return true;
  }
}

// GET /api/v1/litellm/status - Diagnóstico e lista de modelos do LiteLLM
app.get('/api/v1/litellm/status', async (_req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  // Health do LiteLLM fica na raiz; LITELLM_URL termina em /v1.
  const baseUrl = LITELLM_URL.replace(/\/v1\/?$/, '');

  let isHealthy = false;
  let models = [];
  let errorMsg = null;

  try {
    // 1. Checa liveness e readiness (Ambos devem responder 2xx).
    const [liveliness, readiness] = await Promise.all([
      fetch(`${baseUrl}/health/liveliness`, { signal: controller.signal }).catch(() => null),
      fetch(`${baseUrl}/health/readiness`, { signal: controller.signal }).catch(() => null)
    ]);
    isHealthy = Boolean(liveliness?.ok && readiness?.ok);

    // 2. Consulta modelos
    const modelsRes = await fetch(`${LITELLM_URL}/models`, {
      headers: LITELLM_API_KEY ? { 'Authorization': `Bearer ${LITELLM_API_KEY}` } : {},
      signal: controller.signal
    }).catch((e) => {
      errorMsg = e.message;
      return null;
    });

    if (modelsRes) {
      if (modelsRes.ok) {
        const mData = await modelsRes.json().catch(() => ({}));
        models = Array.isArray(mData.data) ? mData.data.map(m => ({
          id: m.id,
          owned_by: m.owned_by,
          capabilities: m.capabilities || null
        })) : [];
      } else {
        const errData = await modelsRes.json().catch(() => ({}));
        errorMsg = errData.error || `HTTP ${modelsRes.status}`;
      }
    }
  } catch (err) {
    errorMsg = err.message;
  } finally {
    clearTimeout(timeout);
  }

  res.json({
    success: true,
    gateway_url: LITELLM_URL,
    chat_endpoint: `${LITELLM_URL}/chat/completions`,
    has_api_key: Boolean(LITELLM_API_KEY),
    healthy: isHealthy,
    error: errorMsg,
    total_models: models.length,
    models
  });
});

// Constantes de validação
const ALLOWED_MODEL_TIERS = ['tier_1', 'tier_2', 'tier_3'];

// GET /api/v1/modelos - Listar todos os modelos
app.get('/api/v1/modelos', async (_req, res) => {
  if (!pool || !syncModelos) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  try {
    const data = await syncModelos.listar();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[api] Erro ao listar modelos:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao consultar modelos' });
  }
});

// POST /api/v1/modelos - Cadastrar novo modelo
app.post('/api/v1/modelos', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const { provedor, modelo, tier, input_per_1m, cached_per_1m, output_per_1m, reasoning_per_1m, cache_creation_per_1m, ativo } = req.body;

  // Sanitização rigorosa
  const provClean = String(provedor || '').trim().toLowerCase();
  const modClean = String(modelo || '').trim();
  const tierClean = String(tier || 'tier_1').trim().toLowerCase();

  if (!/^[a-zA-Z0-9_-]{2,50}$/.test(provClean)) {
    return res.status(400).json({ success: false, error: 'Provedor inválido (2-50 chars, alfanumérico, hífen ou underline)' });
  }
  if (!/^[a-zA-Z0-9_./:-]{2,100}$/.test(modClean)) {
    return res.status(400).json({ success: false, error: 'Nome de modelo inválido (2-100 chars)' });
  }
  if (!ALLOWED_MODEL_TIERS.includes(tierClean)) {
    return res.status(400).json({ success: false, error: 'Tier inválido. Opções: tier_1, tier_2, tier_3' });
  }

  const pInput = Math.max(0, Math.min(10000, Number(input_per_1m) || 0));
  const pCached = Math.max(0, Math.min(10000, Number(cached_per_1m) || 0));
  const pOutput = Math.max(0, Math.min(10000, Number(output_per_1m) || 0));
  const pReasoning = Math.max(0, Math.min(10000, Number(reasoning_per_1m) || 0));
  const pCacheCreation = Math.max(0, Math.min(10000, Number(cache_creation_per_1m) || 0));
  const isAtivo = ativo !== false;

  try {
    const insertRes = await pool.query(
      `INSERT INTO precos_modelos (provedor, modelo, tier, input_per_1m, cached_per_1m, output_per_1m, reasoning_per_1m, cache_creation_per_1m, moeda, vigente_de, ativo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'USD', NOW(), $9)
       RETURNING *`,
      [provClean, modClean, tierClean, pInput, pCached, pOutput, pReasoning, pCacheCreation, isAtivo]
    );
    const linha = insertRes.rows[0];
    const sincronizacao = await syncModelos.aplicarModelo(linha);
    res.status(201).json({ success: true, data: linha, sincronizacao });
    logger.writeLog('info', 'modelos', `Modelo cadastrado: ${provClean}/${modClean}`, {
      modelo_id: linha.id, tier: tierClean, ativo: isAtivo, sincronizacao
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao cadastrar modelo:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao salvar modelo no banco' });
  }
});

// PUT /api/v1/modelos/:id - Atualizar modelo existente
app.put('/api/v1/modelos/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ success: false, error: 'ID inválido' });

  const { provedor, modelo, tier, input_per_1m, cached_per_1m, output_per_1m, reasoning_per_1m, cache_creation_per_1m, ativo } = req.body;

  const provClean = String(provedor || '').trim().toLowerCase();
  const modClean = String(modelo || '').trim();
  const tierClean = String(tier || 'tier_1').trim().toLowerCase();

  if (!/^[a-zA-Z0-9_-]{2,50}$/.test(provClean)) {
    return res.status(400).json({ success: false, error: 'Provedor inválido' });
  }
  if (!/^[a-zA-Z0-9_./:-]{2,100}$/.test(modClean)) {
    return res.status(400).json({ success: false, error: 'Nome de modelo inválido' });
  }
  if (!ALLOWED_MODEL_TIERS.includes(tierClean)) {
    return res.status(400).json({ success: false, error: 'Tier inválido. Opções: tier_1, tier_2, tier_3' });
  }

  const pInput = Math.max(0, Math.min(10000, Number(input_per_1m) || 0));
  const pCached = Math.max(0, Math.min(10000, Number(cached_per_1m) || 0));
  const pOutput = Math.max(0, Math.min(10000, Number(output_per_1m) || 0));
  const pReasoning = Math.max(0, Math.min(10000, Number(reasoning_per_1m) || 0));
  const pCacheCreation = Math.max(0, Math.min(10000, Number(cache_creation_per_1m) || 0));
  const isAtivo = ativo !== false;

  try {
    const updateRes = await pool.query(
      `UPDATE precos_modelos
       SET provedor = $1, modelo = $2, tier = $3, input_per_1m = $4, cached_per_1m = $5,
           output_per_1m = $6, reasoning_per_1m = $7, cache_creation_per_1m = $8, ativo = $9
       WHERE id = $10
       RETURNING *`,
      [provClean, modClean, tierClean, pInput, pCached, pOutput, pReasoning, pCacheCreation, isAtivo, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Modelo não encontrado' });
    }
    const linha = updateRes.rows[0];
    const sincronizacao = await syncModelos.aplicarModelo(linha);
    res.json({ success: true, data: linha, sincronizacao });
    logger.writeLog('info', 'modelos', `Modelo atualizado: ${provClean}/${modClean}`, {
      modelo_id: id, tier: tierClean, ativo: isAtivo, sincronizacao
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao atualizar modelo:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao atualizar modelo' });
  }
});

// DELETE /api/v1/modelos/:id - Excluir modelo ou desativar com segurança
app.delete('/api/v1/modelos/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ success: false, error: 'ID inválido' });

  try {
    // Linha completa: a remoção externa precisa do id para gravar o estado.
    const modRes = await pool.query('SELECT * FROM precos_modelos WHERE id = $1', [id]);
    if (modRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Modelo não encontrado' });
    }
    const linha = modRes.rows[0];
    const { provedor, modelo } = linha;
    const sincronizacao = await syncModelos.removerModelo(linha);
    const pendente = Object.values(sincronizacao).includes('pendente');

    // Falha externa: preserva linha e external_id para a próxima reconciliação.
    if (pendente) {
      await pool.query('UPDATE precos_modelos SET ativo = false WHERE id = $1', [id]);
      return res.json({
        success: true,
        action: 'removido_parcial',
        sincronizacao,
        message: 'Remoção externa pendente; modelo desativado para nova tentativa.'
      });
    }

    // Checa se possui registros no ledger de uso de tokens
    const usageCheck = await pool.query(
      'SELECT 1 FROM uso_tokens WHERE provedor = $1 AND modelo = $2 LIMIT 1',
      [provedor, modelo]
    );

    if (usageCheck.rowCount > 0) {
      // Protege integridade referencial histórica desativando o modelo
      await pool.query('UPDATE precos_modelos SET ativo = false WHERE id = $1', [id]);
      return res.json({
        success: true,
        action: 'desativado',
        sincronizacao,
        message: 'Modelo possui histórico financeiro; foi desativado em vez de excluído para preservar auditoria.'
      });
    }

    await pool.query('DELETE FROM precos_modelos WHERE id = $1', [id]);
    res.json({ success: true, action: 'removido', sincronizacao, message: 'Modelo removido com sucesso' });
    logger.writeLog('info', 'modelos', `Modelo removido: ${provedor}/${modelo}`, {
      modelo_id: id, sincronizacao
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao excluir modelo:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao excluir modelo' });
  }
});

// POST /api/v1/modelos/sincronizar - Reconcilia catálogo ↔ LiteLLM ↔ Langfuse
app.post('/api/v1/modelos/sincronizar', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool || !syncModelos) return res.status(500).json({ success: false, error: 'Postgres não conectado' });

  const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local';
  const rateLimitOk = await checkTestRateLimitRedis(`modelos-sync:${clientIp}`, 5, 60_000);
  if (!rateLimitOk) {
    return res.status(429).json({ success: false, error: 'Limite de sincronizações atingido (máx 5 por minuto). Aguarde.' });
  }

  try {
    const data = await syncModelos.reconciliar();
    res.json({ success: true, data });
    logger.writeLog('info', 'modelos', 'Reconciliação manual concluída', data).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao sincronizar modelos:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao sincronizar modelos' });
  }
});

// POST /api/v1/modelos/:id/testar - Testar inferência/ping do modelo via LiteLLM
app.post('/api/v1/modelos/:id/testar', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ success: false, error: 'ID inválido' });

  const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local';
  const rateLimitOk = await checkTestRateLimitRedis(clientIp);
  if (!rateLimitOk) {
    return res.status(429).json({ success: false, error: 'Limite de testes atingido (máx 10 por minuto). Aguarde.' });
  }

  try {
    const modRes = await pool.query('SELECT provedor, modelo, ativo FROM precos_modelos WHERE id = $1', [id]);
    if (modRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Modelo não encontrado' });
    }
    const record = modRes.rows[0];
    const slug = slugModelo(record);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000); // 12s timeout estrito

    const startTime = Date.now();
    let statusHttp = 0;
    let rawResponse = null;

    try {
      const response = await fetch(`${LITELLM_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${LITELLM_API_KEY}`
        },
        body: JSON.stringify({
          model: slugModelo(record),
          messages: [{ role: 'user', content: 'Responda apenas "OK" em 1 palavra.' }],
          max_tokens: 5,
          temperature: 0.1
        }),
        signal: controller.signal
      });

      clearTimeout(timeout);
      statusHttp = response.status;
      rawResponse = await response.json().catch(() => ({}));

      const latencyMs = Date.now() - startTime;
      const endpointUsed = `${LITELLM_URL}/chat/completions`;

      if (!response.ok) {
        return res.status(502).json({
          success: false,
          endpoint_url: endpointUsed,
          modelo_solicitado: slug,
          latency_ms: latencyMs,
          status_http: statusHttp,
          error: rawResponse.error?.message || rawResponse.message || 'Falha na resposta do LiteLLM/LLM',
          raw: rawResponse
        });
      }

      // Captura resposta de texto ou reasoning_content caso presente
      const msg = rawResponse.choices?.[0]?.message || {};
      const reply = msg.content || (msg.reasoning_content ? `[Reasoning]: ${msg.reasoning_content}` : '(resposta vazia)');
      const usage = rawResponse.usage || null;

      res.json({
        success: true,
        endpoint_url: endpointUsed,
        modelo_solicitado: slug,
        latency_ms: latencyMs,
        status_http: statusHttp,
        modelo_retornado: rawResponse.model || slug,
        resposta: reply.trim(),
        usage
      });
    } catch (fetchErr) {
      clearTimeout(timeout);
      const latencyMs = Date.now() - startTime;
      const isTimeout = fetchErr.name === 'AbortError';

      res.status(504).json({
        success: false,
        endpoint_url: `${LITELLM_URL}/chat/completions`,
        modelo_solicitado: slug,
        latency_ms: latencyMs,
        error: isTimeout ? 'Timeout: o modelo não respondeu em até 12 segundos' : `Erro de conexão com LiteLLM: ${fetchErr.message}`
      });
    }
  } catch (err) {
    console.error('[api] Erro ao testar modelo:', err.message);
    res.status(500).json({ success: false, error: 'Falha interna ao processar teste' });
  }
});

// -----------------------------------------------------------------------------
// ROTAS DE GESTÃO DE PROMPTS PADRÃO (/api/v1/prompts-padrao)
// -----------------------------------------------------------------------------

// GET /api/v1/prompts-padrao - Listar todos os prompts padrão
app.get('/api/v1/prompts-padrao', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  try {
    const { ativo } = req.query;
    const conditions = [];
    const values = [];

    if (ativo !== undefined && (ativo === 'true' || ativo === 'false')) {
      values.push(ativo === 'true');
      conditions.push(`ativo = $${values.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT id, chave, nome, descricao, conteudo, modelo_sugerido,
             variaveis, ativo, versao, criado_em, atualizado_em
      FROM prompts_padrao
      ${whereClause}
      ORDER BY ativo DESC, nome ASC
    `;

    const result = await pool.query(query, values);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[api] Erro ao listar prompts padrão:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao consultar prompts padrão' });
  }
});

// GET /api/v1/prompts-padrao/:id - Obter prompt padrão por ID ou chave
app.get('/api/v1/prompts-padrao/:id', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const rawId = req.params.id;

  try {
    const isNumeric = /^\d+$/.test(rawId);
    const query = isNumeric
      ? 'SELECT * FROM prompts_padrao WHERE id = $1'
      : 'SELECT * FROM prompts_padrao WHERE chave = $1';
    const params = isNumeric ? [parseInt(rawId, 10)] : [rawId.trim().toLowerCase()];

    const result = await pool.query(query, params);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Prompt padrão não encontrado' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('[api] Erro ao buscar prompt padrão:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao consultar prompt padrão' });
  }
});

// POST /api/v1/prompts-padrao - Cadastrar novo prompt padrão
app.post('/api/v1/prompts-padrao', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const { chave, nome, descricao, conteudo, modelo_sugerido, variaveis, ativo } = req.body;

  const chaveClean = String(chave || '').trim().toLowerCase();
  const nomeClean = String(nome || '').trim();
  const conteudoClean = String(conteudo || '').trim();
  const descClean = String(descricao || '').trim();
  const modClean = String(modelo_sugerido || '').trim();

  // Validação estrita
  if (!/^[a-z0-9_-]{3,100}$/.test(chaveClean)) {
    return res.status(400).json({
      success: false,
      error: 'Chave inválida. Use de 3 a 100 caracteres minúsculos, números, underline ou hífen (ex: roteador_modelos).'
    });
  }

  if (nomeClean.length < 2 || nomeClean.length > 200) {
    return res.status(400).json({ success: false, error: 'Nome do prompt deve ter entre 2 e 200 caracteres.' });
  }

  if (!conteudoClean || conteudoClean.length > 500000) {
    return res.status(400).json({ success: false, error: 'Conteúdo do prompt é obrigatório e deve ter no máximo 500KB.' });
  }

  // Valida integridade referencial do modelo sugerido
  if (modClean) {
    const checkModel = await pool.query(
      'SELECT 1 FROM precos_modelos WHERE modelo = $1 AND ativo = true LIMIT 1',
      [modClean]
    );
    if (checkModel.rowCount === 0) {
      return res.status(400).json({
        success: false,
        error: `O modelo "${modClean}" não está cadastrado ou ativo na tabela de modelos.`
      });
    }
  }

  let varsJson = '[]';
  try {
    varsJson = Array.isArray(variaveis) ? JSON.stringify(variaveis) : (variaveis ? JSON.stringify([variaveis]) : '[]');
  } catch (_e) {
    varsJson = '[]';
  }

  const isAtivo = ativo !== false;

  try {
    // Checa duplicação de chave
    const checkDup = await pool.query('SELECT 1 FROM prompts_padrao WHERE chave = $1', [chaveClean]);
    if (checkDup.rowCount > 0) {
      return res.status(409).json({ success: false, error: `Já existe um prompt padrão cadastrado com a chave "${chaveClean}".` });
    }

    const insertRes = await pool.query(
      `INSERT INTO prompts_padrao (chave, nome, descricao, conteudo, modelo_sugerido, variaveis, ativo, versao, criado_em, atualizado_em)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 1, NOW(), NOW())
       RETURNING *`,
      [chaveClean, nomeClean, descClean, conteudoClean, modClean || null, varsJson, isAtivo]
    );

    res.status(201).json({ success: true, data: insertRes.rows[0] });
    logger.writeLog('info', 'prompts-padrao', `Prompt padrão cadastrado: ${chaveClean}`, {
      prompt_id: insertRes.rows[0].id, chave: chaveClean
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao cadastrar prompt padrão:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao salvar prompt padrão' });
  }
});

// PUT /api/v1/prompts-padrao/:id - Atualizar prompt padrão
app.put('/api/v1/prompts-padrao/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ success: false, error: 'ID inválido' });

  const { chave, nome, descricao, conteudo, modelo_sugerido, variaveis, ativo } = req.body;

  const chaveClean = String(chave || '').trim().toLowerCase();
  const nomeClean = String(nome || '').trim();
  const conteudoClean = String(conteudo || '').trim();
  const descClean = String(descricao || '').trim();
  const modClean = String(modelo_sugerido || '').trim();

  if (!/^[a-z0-9_-]{3,100}$/.test(chaveClean)) {
    return res.status(400).json({ success: false, error: 'Chave inválida (3-100 chars, alfanumérico, hífen ou underline).' });
  }

  if (nomeClean.length < 2 || nomeClean.length > 200) {
    return res.status(400).json({ success: false, error: 'Nome do prompt deve ter entre 2 e 200 caracteres.' });
  }

  if (!conteudoClean || conteudoClean.length > 500000) {
    return res.status(400).json({ success: false, error: 'Conteúdo do prompt é obrigatório (máx 500KB).' });
  }

  // Valida integridade referencial do modelo sugerido
  if (modClean) {
    const checkModel = await pool.query(
      'SELECT 1 FROM precos_modelos WHERE modelo = $1 AND ativo = true LIMIT 1',
      [modClean]
    );
    if (checkModel.rowCount === 0) {
      return res.status(400).json({
        success: false,
        error: `O modelo "${modClean}" não está cadastrado ou ativo na tabela de modelos.`
      });
    }
  }

  let varsJson = '[]';
  try {
    varsJson = Array.isArray(variaveis) ? JSON.stringify(variaveis) : (variaveis ? JSON.stringify([variaveis]) : '[]');
  } catch (_e) {
    varsJson = '[]';
  }

  const isAtivo = ativo !== false;

  try {
    // Checa duplicação de chave em outro registro
    const checkDup = await pool.query('SELECT id FROM prompts_padrao WHERE chave = $1 AND id <> $2', [chaveClean, id]);
    if (checkDup.rowCount > 0) {
      return res.status(409).json({ success: false, error: `A chave "${chaveClean}" já está em uso por outro prompt.` });
    }

    const updateRes = await pool.query(
      `UPDATE prompts_padrao
       SET chave = $1, nome = $2, descricao = $3, conteudo = $4,
           modelo_sugerido = $5, variaveis = $6::jsonb, ativo = $7,
           versao = versao + 1, atualizado_em = NOW()
       WHERE id = $8
       RETURNING *`,
      [chaveClean, nomeClean, descClean, conteudoClean, modClean || null, varsJson, isAtivo, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Prompt padrão não encontrado' });
    }

    res.json({ success: true, data: updateRes.rows[0] });
    logger.writeLog('info', 'prompts-padrao', `Prompt padrão atualizado: ${chaveClean}`, {
      prompt_id: id, chave: chaveClean, ativo: isAtivo
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao atualizar prompt padrão:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao atualizar prompt padrão' });
  }
});

// DELETE /api/v1/prompts-padrao/:id - Excluir ou desativar com proteção de integridade
app.delete('/api/v1/prompts-padrao/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Acesso restrito a administradores.' });
  }
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (!id || id <= 0) return res.status(400).json({ success: false, error: 'ID inválido' });

  try {
    const promptRes = await pool.query('SELECT chave FROM prompts_padrao WHERE id = $1', [id]);
    if (promptRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Prompt padrão não encontrado' });
    }

    const { chave } = promptRes.rows[0];

    // Proteção de segurança industrial: o prompt core do sistema não deve ser destruído
    if (chave === 'roteador_modelos_economia') {
      await pool.query('UPDATE prompts_padrao SET ativo = false WHERE id = $1', [id]);
      return res.json({
        success: true,
        action: 'desativado',
        message: 'Prompt mestre do sistema foi desativado em vez de excluído para evitar interrupção de fluxos n8n.'
      });
    }

    await pool.query('DELETE FROM prompts_padrao WHERE id = $1', [id]);
    res.json({ success: true, action: 'removido', message: 'Prompt padrão removido com sucesso' });
    logger.writeLog('info', 'prompts-padrao', `Prompt padrão removido: ${chave}`, { prompt_id: id, chave }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao excluir prompt padrão:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao excluir prompt padrão' });
  }
});

// -----------------------------------------------------------------------------
// BASE DE CONHECIMENTO & RAG (pgvector)
// -----------------------------------------------------------------------------

// GET /api/v1/conhecimento/stats - Métricas agregadas de conhecimento e vetores
app.get('/api/v1/conhecimento/stats', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  try {
    const isAdm = isAdmin(req);
    const filter = isAdm ? '' : "WHERE (instance_id = $1 OR metadata->>'instance_id' = $1)";
    const params = isAdm ? [] : [req.user.cliente_id];
    const statsQuery = `
      SELECT
        COUNT(*)::int AS total_fragmentos,
        COUNT(DISTINCT COALESCE(instance_id, metadata->>'instance_id'))::int AS total_tenants,
        COUNT(CASE WHEN embedding IS NOT NULL THEN 1 END)::int AS com_vetor,
        COUNT(CASE WHEN embedding IS NULL THEN 1 END)::int AS sem_vetor,
        COALESCE(ROUND(AVG(LENGTH(text))), 0)::int AS media_caracteres
      FROM base_conhecimento
      ${filter}
    `;
    const result = await pool.query(statsQuery, params);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('[api] Erro ao buscar métricas de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao consultar métricas da base de conhecimento' });
  }
});

// GET /api/v1/conhecimento - Listar fragmentos com paginação, filtro e busca trigram
app.get('/api/v1/conhecimento', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  try {
    const { instance_id, busca, before_id } = req.query;
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit || '25', 10)));
    const offset = (page - 1) * limit;

    const conditions = [];
    const values = [];

    let targetInstance = null;
    if (isAdmin(req)) {
      if (instance_id && instance_id !== 'all') {
        targetInstance = instance_id.trim();
      }
    } else {
      if (instance_id && instance_id !== 'all' && instance_id.trim() !== req.user.cliente_id) {
        return res.status(403).json({ success: false, error: 'Acesso negado aos documentos deste cliente.' });
      }
      targetInstance = req.user.cliente_id;
    }

    if (targetInstance) {
      values.push(targetInstance);
      conditions.push(`(b.instance_id = $${values.length} OR b.metadata->>'instance_id' = $${values.length})`);
    }

    if (busca && busca.trim().length > 0) {
      values.push(`%${busca.trim()}%`);
      conditions.push(`(b.text ILIKE $${values.length} OR b.metadata::text ILIKE $${values.length})`);
    }

    if (before_id && parseInt(before_id, 10) > 0) {
      values.push(parseInt(before_id, 10));
      conditions.push(`b.id < $${values.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Projeção segura: NUNCA trafegar o vetor float32 bruto de 3072 posições
    const query = `
      SELECT
        b.id,
        COALESCE(b.instance_id, b.metadata->>'instance_id') AS instance_id,
        COALESCE(c.nome, b.instance_id, b.metadata->>'instance_id', 'Sem cliente') AS cliente_nome,
        b.text,
        b.metadata,
        LENGTH(b.text) AS tamanho_caracteres,
        (b.embedding IS NOT NULL) AS tem_vetor,
        CASE WHEN b.embedding IS NOT NULL THEN 3072 ELSE 0 END AS dimensao_vetor,
        COALESCE(b.criado_em, NOW()) AS criado_em,
        COUNT(*) OVER() AS total_count
      FROM base_conhecimento b
      LEFT JOIN clientes c ON c.id = COALESCE(b.instance_id, b.metadata->>'instance_id')
      ${whereClause}
      ORDER BY b.id DESC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}
    `;

    values.push(limit, offset);

    const result = await pool.query(query, values);
    const totalCount = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
    const totalPages = Math.ceil(totalCount / limit);

    // Remove total_count de cada item para payload limpo
    const items = result.rows.map(row => {
      const { total_count, ...clean } = row;
      return clean;
    });

    res.json({
      success: true,
      data: items,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages
      }
    });
  } catch (err) {
    console.error('[api] Erro ao listar fragmentos de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao consultar fragmentos da base de conhecimento' });
  }
});

// GET /api/v1/conhecimento/:id - Obter fragmento individual com metadados detalhados
app.get('/api/v1/conhecimento/:id', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ success: false, error: 'ID inválido' });

  try {
    const query = `
      SELECT
        b.id,
        COALESCE(b.instance_id, b.metadata->>'instance_id') AS instance_id,
        COALESCE(c.nome, b.instance_id, b.metadata->>'instance_id', 'Sem cliente') AS cliente_nome,
        b.text,
        b.metadata,
        LENGTH(b.text) AS tamanho_caracteres,
        (b.embedding IS NOT NULL) AS tem_vetor,
        CASE WHEN b.embedding IS NOT NULL THEN 3072 ELSE 0 END AS dimensao_vetor,
        COALESCE(b.criado_em, NOW()) AS criado_em,
        b.atualizado_em
      FROM base_conhecimento b
      LEFT JOIN clientes c ON c.id = COALESCE(b.instance_id, b.metadata->>'instance_id')
      WHERE b.id = $1
    `;
    const result = await pool.query(query, [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Fragmento não encontrado' });
    }
    const doc = result.rows[0];
    if (!canAccessInstance(req, doc.instance_id)) {
      return res.status(403).json({ success: false, error: 'Acesso negado a este fragmento.' });
    }
    res.json({ success: true, data: doc });
  } catch (err) {
    console.error('[api] Erro ao obter fragmento de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao buscar fragmento de conhecimento' });
  }
});

// POST /api/v1/conhecimento - Inserir novo fragmento textual de conhecimento
app.post('/api/v1/conhecimento', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const { instance_id, text, metadata } = req.body;

  if (!instance_id || typeof instance_id !== 'string') {
    return res.status(400).json({ success: false, error: 'ID da instância (cliente) é obrigatório' });
  }
  if (!canAccessInstance(req, instance_id)) {
    return res.status(403).json({ success: false, error: 'Acesso negado para cadastrar conhecimento em outro cliente.' });
  }
  if (!text || typeof text !== 'string' || text.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'Conteúdo textual do documento é obrigatório' });
  }

  let parsedMetadata = {};
  if (metadata) {
    if (typeof metadata === 'object') {
      parsedMetadata = metadata;
    } else if (typeof metadata === 'string') {
      try {
        parsedMetadata = JSON.parse(metadata);
      } catch (e) {
        return res.status(400).json({ success: false, error: 'Metadados devem ser um JSON válido' });
      }
    }
  }

  try {
    // Insere sem vetor (ficará com status pendente até n8n/processador gerar embedding)
    const insertQuery = `
      INSERT INTO base_conhecimento (instance_id, text, metadata, criado_em, atualizado_em)
      VALUES ($1, $2, $3, NOW(), NOW())
      RETURNING id, instance_id, LENGTH(text) AS tamanho_caracteres, criado_em
    `;
    const result = await pool.query(insertQuery, [instance_id.trim(), text.trim(), JSON.stringify(parsedMetadata)]);
    res.status(201).json({ success: true, data: result.rows[0], message: 'Fragmento cadastrado com sucesso' });
    logger.writeLog('info', 'conhecimento', `Fragmento de conhecimento cadastrado (#${result.rows[0].id})`, {
      fragmento_id: result.rows[0].id,
      instancia: instance_id,
      caracteres: result.rows[0].tamanho_caracteres
    }, instance_id).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao cadastrar fragmento de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao salvar fragmento no banco de dados' });
  }
});

// DELETE /api/v1/conhecimento/:id - Remover fragmento individual
app.delete('/api/v1/conhecimento/:id', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ success: false, error: 'ID inválido' });

  try {
    if (!isAdmin(req)) {
      const checkDoc = await pool.query("SELECT COALESCE(instance_id, metadata->>'instance_id') AS inst_id FROM base_conhecimento WHERE id = $1", [id]);
      if (checkDoc.rowCount > 0 && !canAccessInstance(req, checkDoc.rows[0].inst_id)) {
        return res.status(403).json({ success: false, error: 'Acesso negado para excluir fragmento de outro cliente.' });
      }
    }
    const result = await pool.query('DELETE FROM base_conhecimento WHERE id = $1 RETURNING id', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Fragmento não encontrado' });
    }
    res.json({ success: true, message: 'Fragmento removido com sucesso' });
    logger.writeLog('info', 'conhecimento', `Fragmento de conhecimento removido (#${id})`, { fragmento_id: id }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro ao excluir fragmento de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao remover fragmento' });
  }
});

// POST /api/v1/conhecimento/bulk-delete - Exclusão em lote industrial
app.post('/api/v1/conhecimento/bulk-delete', async (req, res) => {
  if (!pool) return res.status(500).json({ success: false, error: 'Postgres não conectado' });
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, error: 'Array de IDs é obrigatório' });
  }

  const cleanIds = ids.map(id => parseInt(id, 10)).filter(id => !isNaN(id) && id > 0);
  if (cleanIds.length === 0) {
    return res.status(400).json({ success: false, error: 'Nenhum ID numérico válido fornecido' });
  }

  try {
    if (!isAdmin(req)) {
      const checkDocs = await pool.query(
        "SELECT id FROM base_conhecimento WHERE id = ANY($1::int[]) AND COALESCE(instance_id, metadata->>'instance_id') != $2",
        [cleanIds, req.user.cliente_id]
      );
      if (checkDocs.rowCount > 0) {
        return res.status(403).json({ success: false, error: 'Acesso negado para excluir fragmentos de outros clientes.' });
      }
    }
    const result = await pool.query('DELETE FROM base_conhecimento WHERE id = ANY($1::int[]) RETURNING id', [cleanIds]);
    res.json({
      success: true,
      removidos: result.rowCount,
      message: `${result.rowCount} fragmento(s) removido(s) com sucesso`
    });
    logger.writeLog('info', 'conhecimento', `Exclusão em lote: ${result.rowCount} fragmento(s)`, {
      solicitados: cleanIds.length,
      removidos: result.rowCount
    }).catch(() => {});
  } catch (err) {
    console.error('[api] Erro na exclusão em lote de conhecimento:', err.message);
    res.status(500).json({ success: false, error: 'Falha ao excluir fragmentos em lote' });
  }
});

// Middleware global de tratamento de erros (impede vazamento de stack traces e padroniza JSON)
app.use((err, req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    logger.writeLogThrottled(
      'payload_invalido',
      60 * 1000,
      'warn',
      'server',
      'Payload JSON malformado ou inválido recebido',
      { rota: req.path, request_id: req.requestId || null, ip: logger.maskIp(req.ip) }
    ).catch(() => {});
    return res.status(400).json({ success: false, error: 'Payload JSON malformado ou inválido.' });
  }
  if (err.type === 'entity.too.large') {
    logger.writeLog('warn', 'server', 'Payload acima do limite (256KB)', {
      rota: req.path,
      request_id: req.requestId || null,
      ip: logger.maskIp(req.ip)
    }).catch(() => {});
    return res.status(413).json({ success: false, error: 'Payload excede o limite máximo permitido de 256KB.' });
  }
  console.error('[server] Erro não tratado:', err.message);
  logger.writeLog('error', 'server', `Erro não tratado: ${err.message}`, {
    rota: req.path,
    metodo: req.method,
    status: err.status || 500,
    request_id: req.requestId || null,
    stack: err.stack || ''
  }, req.user?.cliente_id || null).catch(() => {});
  res.status(err.status || 500).json({ success: false, error: 'Erro interno no processamento da requisição.' });
});

// Falhas fora do ciclo de request também precisam ser visíveis na aba de logs.
process.on('unhandledRejection', (reason) => {
  const erro = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[process] unhandledRejection:', erro.message);
  logger.writeLog('critical', 'process', `Promise rejeitada sem tratamento: ${erro.message}`, {
    stack: erro.stack || ''
  }).catch(() => {});
});

process.on('uncaughtException', (erro) => {
  console.error('[process] uncaughtException:', erro.message);
  // Estado do processo é inseguro para continuar: registra e deixa o
  // `restart: unless-stopped` do Compose recolocar o container no ar.
  logger.writeLog('critical', 'process', `Exceção não capturada: ${erro.message}`, {
    stack: erro.stack || ''
  }).finally(() => {
    setTimeout(() => process.exit(1), 500);
  });
});

// Fecha os dois pools no desligamento graceful, sem expor connection strings.
async function encerrarPools() {
  await Promise.allSettled([pool?.end(), gatewayPool?.end()]);
  process.exit(0);
}
process.once('SIGTERM', encerrarPools);
process.once('SIGINT', encerrarPools);

// Inicia servidor HTTP
app.listen(port, '0.0.0.0', async () => {
  console.log(`[dashboard] Painel administrativo ativo na porta ${port}`);
  if (pool) {
    await auth.initAdminUser(pool);

    // Semeia o cache com o histórico do banco: a aba abre populada mesmo após
    // um restart do container (antes ela mostrava "cache vazio").
    const aquecidos = await logger.warmup();
    if (aquecidos > 0) console.log(`[log] Cache aquecido com ${aquecidos} entrada(s) de system_logs.`);

    // Reconciliação inicial sem await: o listen não depende dos serviços externos.
    syncModelos.reconciliar().catch((err) => {
      logger.writeLog('warn', 'modelos', 'Reconciliação inicial falhou', {
        erro: err?.mensagem || 'indisponível'
      }).catch(() => {});
      return null;
    }).then((r) => {
      if (r) logger.writeLog('info', 'modelos', 'Reconciliação inicial concluída', r).catch(() => {});
    });

    // Retenção automática (diária) — sem isso a tabela cresce indefinidamente.
    const retencaoDias = parseInt(process.env.LOG_RETENTION_DAYS || '90', 10);
    logger.startRetentionJob({ dias: Number.isFinite(retencaoDias) ? retencaoDias : 90 });
  }
});
