'use strict';

// Helpers de autorização compartilhados pelo servidor do Dashboard.
// A role 'servico' (Basic Auth da allowlist de logs) nunca é admin.

function isAdmin(req) {
  return Boolean(req.user && req.user.role === 'admin');
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) {
    return res.status(403).json({ success: false, error: 'Apenas administradores' });
  }
  return next();
}

module.exports = { isAdmin, requireAdmin };
