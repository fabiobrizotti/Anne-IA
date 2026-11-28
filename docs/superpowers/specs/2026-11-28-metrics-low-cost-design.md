# Design — Métricas da VPS com custo mínimo

Status: aguardando aprovação · Branch: `dev` · HEAD de referência: `27706e8` · Data: 2026-11-28

## Intent

Fazer a aba **Desempenho** mostrar CPU, RAM e disco da VPS inteira sem aumentar o gasto do coletor. Hoje o endpoint responde `fonte: "indisponivel"`, `motivo: "cgroup_ausente"`: o root do cgroup v2 não expõe `memory.current`, `memory.max` nem `cpu.max`, e o coletor lê exatamente esses arquivos.

## Goals

- Exibir `cpu`, `memoria` e `disco` preenchidos para o administrador.
- Reduzir, não aumentar, o custo por coleta em relação ao código atual.
- Manter o contrato da API (`200`, `Cache-Control: no-store`, `fonte`, `motivo`, `null` no fallback).

## Non-goals

- Medir containers individualmente ou usar `docker.sock`.
- Instalar pacotes, montar outro filesystem ou criar serviço/tabela.
- Mudar UI, cadência de polling ou sistema de cache.

## Anti-goals

- Leitura em background no servidor sem request: o coletor continua sob demanda.
- Trocar a fonte por algo que reflita só o limite do container: o objetivo é a VPS.

## Constraints

- `setup/postgres/init.sql` não muda; nada de schema novo.
- Dashboard Node.js 20 Alpine, zero dependências novas, `<30 MB` de RAM.
- `README.md`, `.env.example` e o mount `${HOST_CGROUP_PATH}:/host-cgroup:ro` seguem como SSOT operacional.
- Sem push, merge, tag, PR ou deploy sem pedido explícito.

## Approaches

| Abordagem | Custo medido (200 iterações, p50 / CPU por coleta) | Trade-off |
|---|---|---|
| **Leitura mínima — escolhida** | **0,138 ms / 0,265 ms** | 3 arquivos; RAM por `MemTotal - MemAvailable`, visão da VPS; ~57% mais barata que o atual |
| Somar `memory.current` dos 10 subcgroups | 0,589 ms / 1,07 ms | mais literal ao cgroup, porém ~4x mais CPU e I/O; contraria a restrição |
| Manter os 6 arquivos atuais | 0,323 ms / 0,62 ms | quebra no root e lê `cpu.max` sem uso |

Escolha: leitura mínima. O `cpu.max` é lido hoje mas nunca usado no cálculo; removê-lo elimina uma leitura morta e um ponto de falha.

## Como (decisões já tomadas)

- `CAMINHOS` em `dashboard/src/metrics.js` passa a ter apenas: `cpuStat`, `cpusEffective`, `meminfo`. Remover `memoriaAtual`, `memoriaMax`, `cpuMax`.
- `parsearMemoria` passa a receber só o texto de `/proc/meminfo`: `total_bytes = MemTotal × 1024`, `usada_bytes = (MemTotal - MemAvailable) × 1024`, percentual limitado a 0–100.
- Se `MemAvailable` estiver ausente, for inválido ou maior que `MemTotal`, `parsearMemoria` devolve `NaN` nos três campos como sentinela; `coletarMetricas` converte isso em `fonte: "indisponivel"`, `motivo: "dados_invalidos"`, sem exceção e sem `NaN` na resposta HTTP.
- `coletarMetricas` mantém: `Promise.all` das 3 leituras, intervalo de 1 s para o delta de `cpu.stat`, `statfs(METRICS_DISK_PATH)` e os motivos `cgroup_ausente`, `dados_invalidos`, `disco_indisponivel`.
- Cache de 5 s, single-flight e fallback `coleta_falhou` permanecem idênticos; polling da UI permanece em 5 s.
- `fonte` continua `"cgroup-v2-host"` para não quebrar o contrato; `README.md` passa a descrever que CPU vem do cgroup do host e RAM de `/proc/meminfo` do host.

## Testes previstos

- Fixture de `meminfo`: caso feliz (`MemTotal 1000 kB`, `MemAvailable 250 kB` → 768000 bytes usados de 1024000 bytes, 75%), borda (`MemAvailable = MemTotal` → 0%) e falha (`MemAvailable` ausente ou maior que `MemTotal` → `dados_invalidos`).
- Garantir que a leitura de `cpu.max` não ocorre mais (spy de `lerArquivo`).
- Suíte completa: `cd dashboard && npm test`; smoke HTTP com cookie de administrador: `/api/v1/metrics` → `200`, `fonte: cgroup-v2-host`, três blocos numéricos.

## Left to builder

- Um commit `perf(dashboard)` na `dev`, com o menor diff possível.
- Rebuild local do dashboard, validação antes/depois e registro no Segundo Cérebro.
- Nenhuma ação pública ou destrutiva sem pedido explícito.
