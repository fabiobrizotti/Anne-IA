#!/usr/bin/env bash
# ============================================================================
# ANNE-IA — TESTES DAS UIs POR SUBDOMÍNIO (Nginx + DNS privado)
# ============================================================================
# Valida que cada subdomínio chega no seu próprio serviço e que hosts sem
# rota (inclusive ClickHouse /play) continuam com a conexão fechada.
# Executa contra 127.0.0.1 com Host forçado: não depende da tailnet ativa.
# ============================================================================

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${PROJECT_ROOT}"

ENV_FILE="${PROJECT_ROOT}/.env"
[[ -f "${ENV_FILE}" ]] || { echo "[erro] ${ENV_FILE} não encontrado" >&2; exit 1; }

env_get() {
  local key="$1" default="${2:-}"
  local val
  val="$(grep -E "^${key}=" "${ENV_FILE}" | head -1 | cut -d= -f2- || true)"
  val="${val%%#*}"
  val="$(printf '%s' "${val}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  printf '%s' "${val:-${default}}"
}

NGINX_HOST_PORT="$(env_get NGINX_PORT 80)"
TAILSCALE_HOSTNAME="$(env_get TAILSCALE_HOSTNAME anneia-vps)"
DNS_SUFFIX="$(env_get DNS_SUFFIX anneia.internal)"

RED='\033[31m'
GREEN='\033[32m'
NC='\033[0m'
failures=0

ok()   { printf '  %b[ok]%b   %s\n' "${GREEN}" "${NC}" "$*"; }
bad()  { printf '  %b[falha]%b %s\n' "${RED}" "${NC}" "$*"; failures=$((failures + 1)); }

status_for() {
  local host="$1" path="$2"
  curl -s -o /dev/null -w '%{http_code}' -m 8 \
    -H "Host: ${host}" \
    "http://127.0.0.1:${NGINX_HOST_PORT}${path}" 2>/dev/null || true
}

header_for() {
  local host="$1" path="$2" header="$3"
  curl -s -D - -o /dev/null -m 8 \
    -H "Host: ${host}" \
    "http://127.0.0.1:${NGINX_HOST_PORT}${path}" 2>/dev/null \
    | grep -i "^${header}:" | head -1 | tr -d '\r' || true
}

# Cada chamada abaixo nomeia a quebra que detecta: um subdomínio caindo no
# default_server (curl devolve 000), indo para o upstream errado (404/502) ou
# perdendo o redirect da SPA.
expect_one_of() {
  local name="$1" host="$2" path="$3"; shift 3
  local code expected
  code="$(status_for "${host}" "${path}")"
  for expected in "$@"; do
    if [[ "${code}" == "${expected}" ]]; then
      ok "${name} (${host}${path} → ${code})"
      return 0
    fi
  done
  bad "${name} (${host}${path} → ${code}; esperado $*)"
}

expect_closed() {
  local name="$1" host="$2" path="$3"
  local code
  code="$(status_for "${host}" "${path}")"
  if [[ -z "${code}" || "${code}" == "000" ]]; then
    ok "${name} (${host}${path} → conexão fechada)"
  else
    bad "${name} (${host}${path} → ${code}; esperado conexão fechada)"
  fi
}

expect_redirect() {
  local name="$1" host="$2" path="$3" target="$4"
  local location
  location="$(header_for "${host}" "${path}" Location)"
  if [[ "${location}" == *"${target}"* ]]; then
    ok "${name} (${host}${path} → ${location})"
  else
    bad "${name} (${host}${path} → '${location}'; esperado conter ${target})"
  fi
}

echo "==================================================================="
echo " Anne-IA — UIs por subdomínio"
echo " $(date '+%Y-%m-%d %H:%M:%S')"
echo "==================================================================="

echo "--- Rotas existentes não regressam ---"
expect_one_of "Dashboard na raiz permanece acessível" "${TAILSCALE_HOSTNAME}" "/" 200 302
expect_one_of "n8n permanece sob /n8n/" "${TAILSCALE_HOSTNAME}" "/n8n/" 200
expect_one_of "pgAdmin permanece sob /pgadmin/" "${TAILSCALE_HOSTNAME}" "/pgadmin/" 200 302
expect_one_of "RabbitMQ permanece sob /rabbitmq/" "${TAILSCALE_HOSTNAME}" "/rabbitmq/" 200

echo "--- Subdomínios das UIs ---"
expect_redirect "LiteLLM redireciona a raiz para a UI" "litellm.${DNS_SUFFIX}" "/" "/ui/"
expect_one_of "LiteLLM serve a UI" "litellm.${DNS_SUFFIX}" "/ui/" 200
expect_one_of "Langfuse serve o HTML na raiz do host" "langfuse.${DNS_SUFFIX}" "/" 200
expect_one_of "MinIO Console serve o HTML na raiz do host" "minio.${DNS_SUFFIX}" "/" 200
expect_one_of "Evolution Manager serve a SPA" "evolution.${DNS_SUFFIX}" "/manager/" 200
expect_redirect "Evolution redireciona a raiz para o Manager" "evolution.${DNS_SUFFIX}" "/" "/manager/"

echo "--- Superfície fechada ---"
expect_closed "ClickHouse /play continua sem rota" "clickhouse.${DNS_SUFFIX}" "/play"
expect_closed "Host desconhecido continua fechado" "desconhecido.invalido" "/"

if [[ ${failures} -gt 0 ]]; then
  echo "[falha] ${failures} verificação(ões) de subdomínio falharam" >&2
  exit 1
fi
echo "[ok] todos os subdomínios e rotas preservadas respondem como esperado"
