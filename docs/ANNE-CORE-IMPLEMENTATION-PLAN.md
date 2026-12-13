# Plano Técnico de Arquitetura e Implementação — Módulo `core/` (ANNE-AI-INGESTION-PRELOAD)

> **Objetivo**: Migrar o workflow n8n `ANNE-AI-INGESTION-PRELOAD` para um **Worker Service .NET 9 LTS** (C#) rodando 100% via Docker Compose, dentro da pasta `core/`, preservando 100% das convenções do repositório (redes Docker, nomes de serviços, credenciais, variáveis de ambiente, schemas, topologia de filas).

---

## 1. Contexto e Estado Atual

| Item | Detalhe |
|------|---------|
| **Problema** | O pipeline de ingestão de mensagens WhatsApp roda hoje no n8n (`ANNE-AI-INGESTION-PRELOAD`). Precisa ser migrado para C# para performance, observabilidade nativa, tipagem forte e preparação para os próximos módulos (Orquestração, Fatiamento, Tools). |
| **Estado Atual** | Repositório com stack Docker Compose madura: n8n, Evolution API, PostgreSQL/pgvector, Redis (2 instâncias), RabbitMQ (Quorum Queues + DLX/DLQ), LiteLLM, Langfuse, Dashboard (Node.js vanilla), PgBouncer, Nginx, CoreDNS. Zero código C# existente. |
| **Restrições Obrigatórias (AGENTS.md)** | • Branch `dev` obrigatória<br>• Commits Conventional Commits<br>• `README.md` atualizado na mesma entrega<br>• `.env.example` = fonte da verdade estrutural (zero hardcode no Compose)<br>• `setup/postgres/init.sql` = SSOT do banco (idempotente)<br>• Redes isoladas: `public_net` vs `data_net` (internal)<br>• Bind admin/data em `127.0.0.1`<br>• Healthchecks obrigatórios<br>• Senhas Base62 32 chars espelhadas em `CHAVE_*`<br>• Testes executáveis: happy path, edge, failure |

---

## 2. Arquitetura e Estrutura de Pastas (`core/`)

```
core/
├── src/
│   ├── Anne.Ingestion/                    # Projeto principal (Worker Service)
│   │   ├── Anne.Ingestion.csproj
│   │   ├── Program.cs                     # Entry point + DI + Host builder
│   │   ├── appsettings.json               # Configuração base (não versiona segredos)
│   │   ├── appsettings.Development.json   # Overrides para dev local
│   │   ├── Dockerfile                     # Multi-stage build
│   │   ├── .dockerignore
│   │   │
│   │   ├── Configuration/
│   │   │   ├── RabbitMqOptions.cs         # Bindings: queue, exchange, prefetch, DLX
│   │   │   ├── PostgresOptions.cs         # Connection string (via PgBouncer)
│   │   │   ├── RedisOptions.cs            # Connection string + DB index
│   │   │   ├── EvolutionApiOptions.cs     # Base URL, API Key, timeout
│   │   │   ├── IngestionOptions.cs        # Rate limit, block TTL, feature flags
│   │   │   └── OptionsValidators.cs       # FluentValidation / IValidateOptions
│   │   │
│   │   ├── Domain/
│   │   │   ├── Models/
│   │   │   │   ├── InboundMessage.cs      # Payload bruto da Evolution API
│   │   │   │   ├── NormalizedContext.cs   # Contrato de saída para ai.process
│   │   │   │   ├── Cliente.cs             # Mapeamento tabela clientes
│   │   │   │   └── MessageType.cs         # Enum: Conversation, ExtendedText, Ephemeral, Image, Audio, Other
│   │   │   ├── Interfaces/
│   │   │   │   ├── IClienteRepository.cs
│   │   │   │   ├── IBlockStore.cs         # Redis: anne:block:{jid}
│   │   │   │   ├── IRateLimiter.cs        # Redis: anne:ratelimit:{jid}
│   │   │   │   ├── IMessageRouter.cs      # Roteamento por messageType
│   │   │   │   ├── IOutboundPublisher.cs  # RabbitMQ: anne.direct.work / ai.process
│   │   │   │   └── IEvolutionApiClient.cs # HTTP client para notificação rate-limit
│   │   │   └── Events/
│   │   │       └── MessageReceivedEvent.cs
│   │   │
│   │   ├── Infrastructure/
│   │   │   ├── Persistence/
│   │   │   │   ├── ClienteRepository.cs   # Dapper + Npgsql (PgBouncer)
│   │   │   │   └── SqlQueries.cs          # SQL constants
│   │   │   ├── Messaging/
│   │   │   │   ├── RabbitMqConnectionManager.cs  # IConnection + Channel lifecycle
│   │   │   │   ├── InboundConsumer.cs    # Consome anne.inbound.raw.q (manual ACK)
│   │   │   │   └── OutboundPublisher.cs  # Publica em anne.direct.work (persistent)
│   │   │   ├── Cache/
│   │   │   │   ├── RedisBlockStore.cs    # SET/GET anne:block:{jid} com TTL
│   │   │   │   └── RedisRateLimiter.cs   # INCR + EXPIRE anne:ratelimit:{jid}
│   │   │   ├── Http/
│   │   │   │   └── EvolutionApiClient.cs # HttpClient com Polly (retry/timeout)
│   │   │   └── Health/
│   │   │       ├── RabbitMqHealthCheck.cs
│   │   │       ├── PostgresHealthCheck.cs
│   │   │       └── RedisHealthCheck.cs
│   │   │
│   │   ├── Pipeline/
│   │   │   ├── IngestionPipeline.cs      # Orquestra: Consume → Validate → Normalize → Block → RateLimit → Route → Publish
│   │   │   ├── Steps/
│   │   │   │   ├── ValidateClienteStep.cs
│   │   │   │   ├── NormalizeContextStep.cs
│   │   │   │   ├── HumanInterventionBlockStep.cs
│   │   │   │   ├── RateLimitStep.cs
│   │   │   │   ├── MessageTypeRouterStep.cs
│   │   │   │   └── PublishToOrchestrationStep.cs
│   │   │   └── PipelineResult.cs
│   │   │
│   │   ├── Services/
│   │   │   └── IngestionBackgroundService.cs  # BackgroundService (IHostedService)
│   │   │
│   │   └── Extensions/
│   │       ├── ServiceCollectionExtensions.cs  # AddIngestionServices()
│   │       └── WebApplicationExtensions.cs     # MapHealthChecks("/health")
│   │
│   ├── Anne.Ingestion.Tests/              # Testes unitários (xUnit)
│   │   ├── Anne.Ingestion.Tests.csproj
│   │   ├── Domain/
│   │   │   ├── NormalizeContextTests.cs
│   │   │   ├── HumanInterventionBlockTests.cs
│   │   │   ├── RateLimitTests.cs
│   │   │   └── MessageTypeRouterTests.cs
│   │   ├── Infrastructure/
│   │   │   ├── ClienteRepositoryTests.cs       # Testcontainers PostgreSQL
│   │   │   ├── RedisBlockStoreTests.cs         # Testcontainers Redis
│   │   │   └── RedisRateLimiterTests.cs
│   │   └── Pipeline/
│   │       └── IngestionPipelineTests.cs
│   │
│   └── Anne.Ingestion.SmokeTests/         # Smoke test Docker (xUnit + Testcontainers)
│       ├── Anne.Ingestion.SmokeTests.csproj
│       └── FullPipelineSmokeTest.cs
│
├── docker-compose.override.yml.example    # Exemplo de override para dev local
├── .env.example.core                      # Variáveis específicas do core (serão mergeadas no .env.example principal)
├── README.core.md                         # Documentação do módulo
└── nuget.config                           # Sources (nuget.org + GitHub Packages se privado)
```

### Princípios de Design

| Princípio | Aplicação |
|-----------|-----------|
| **Vertical Slices** | Cada step do pipeline é uma classe isolada, testável independentemente. |
| **Dependency Inversion** | Interfaces no `Domain/`, implementações em `Infrastructure/`. |
| **Configuration as Code** | `IOptions<T>` + validação no startup (`OptionsValidators`). |
| **Observabilidade Nativa** | `ILogger<T>`, `ActivitySource` (OpenTelemetry), healthchecks ASP.NET Core. |
| **Resiliência** | Polly para HTTP (Evolution API), RabbitMQ connection recovery, manual ACK com dead-letter nativo. |
| **Feature Flags** | `IngestionOptions.EnableImageProcessing`, `EnableAudioTranscription` (default `false`). |

---

## 3. Pacotes NuGet Selecionados

| Pacote | Versão (mínima) | Justificativa |
|--------|-----------------|---------------|
| `Microsoft.Extensions.Hosting` | 9.0.* | Host builder, `BackgroundService`, DI, configuração. |
| `Microsoft.Extensions.Hosting.WindowsServices` | 9.0.* | Suporte a Windows Service (futuro). |
| `Microsoft.Extensions.Configuration.Json` | 9.0.* | `appsettings.json`. |
| `Microsoft.Extensions.Configuration.EnvironmentVariables` | 9.0.* | Override por env vars (Docker). |
| `Microsoft.Extensions.Options.ConfigurationExtensions` | 9.0.* | `IOptions<T>` pattern. |
| `Microsoft.Extensions.Options.DataAnnotations` | 9.0.* | Validação via DataAnnotations. |
| `FluentValidation.DependencyInjectionExtensions` | 11.* | Validação complexa de options (cross-field). |
| `RabbitMQ.Client` | 6.8.* | Cliente oficial, suporte a Quorum Queues, publisher confirms, connection recovery. |
| `Npgsql` | 8.0.* | Driver PostgreSQL nativo, alto desempenho, suporte a `pgbouncer` (transaction mode). |
| `Dapper` | 2.1.* | Micro-ORM leve, mapeamento direto para `Cliente` model, performance. |
| `StackExchange.Redis` | 2.8.* | Cliente Redis robusto, connection multiplexing, Lua scripting para atomicidade. |
| `Polly` | 8.4.* | Resiliência HTTP (retry, timeout, circuit breaker) para Evolution API. |
| `Polly.Extensions.Http` | 3.0.* | Integração nativa com `IHttpClientFactory`. |
| `System.Text.Json` | 9.0.* | Serialização nativa, `JsonSerializerOptions` configurável, source generation. |
| `Microsoft.AspNetCore.Diagnostics.HealthChecks` | 9.0.* | Healthchecks padronizados (`/health`, `/health/ready`, `/health/live`). |
| `Microsoft.Extensions.Diagnostics.HealthChecks` | 9.0.* | Abstrações para custom health checks. |
| `OpenTelemetry.Extensions.Hosting` | 1.9.* | Instrumentação automática + `ActivitySource` custom. |
| `OpenTelemetry.Exporter.OpenTelemetryProtocol` | 1.9.* | Export OTLP para Langfuse/Collector. |
| `xunit` / `xunit.runner.visualstudio` | 2.9.* | Test framework. |
| `FluentAssertions` | 6.12.* | Assertions legíveis. |
| `Testcontainers` / `Testcontainers.PostgreSql` / `Testcontainers.Redis` / `Testcontainers.RabbitMq` | 3.9.* | Testes de integração reais em containers efêmeros. |
| `Moq` | 4.20.* | Mocking para testes unitários puros. |
| `coverlet.collector` | 6.0.* | Cobertura de código. |

> **Nota**: Versões alinhadas com .NET 9 LTS (nov/2025). Usar `Central Package Management` (`Directory.Packages.props`) para versionamento único.

---

## 4. Estratégia Docker

### 4.1 `core/src/Anne.Ingestion/Dockerfile` (Multi-stage)

```dockerfile
# ============================================================
# STAGE 1: Build (SDK)
# ============================================================
FROM mcr.microsoft.com/dotnet/sdk:9.0-alpine AS build
WORKDIR /src

# Cache de dependências
COPY ["src/Anne.Ingestion/Anne.Ingestion.csproj", "Anne.Ingestion/"]
COPY ["Directory.Packages.props", "."]  # Central Package Management
COPY ["nuget.config", "."]
RUN dotnet restore "Anne.Ingestion/Anne.Ingestion.csproj"

# Build
COPY ["src/Anne.Ingestion/", "Anne.Ingestion/"]
WORKDIR "/src/Anne.Ingestion"
RUN dotnet publish "Anne.Ingestion.csproj" \
    -c Release \
    -o /app/publish \
    --no-restore \
    -p:PublishTrimmed=true \
    -p:TrimMode=partial \
    -p:InvariantGlobalization=true

# ============================================================
# STAGE 2: Runtime (ASP.NET Core Runtime - menor superfície)
# ============================================================
FROM mcr.microsoft.com/dotnet/aspnet:9.0-alpine AS runtime
WORKDIR /app

# Non-root user (UID 10001 = DASHBOARD_UID para consistência)
RUN adduser -u 10001 -D -H appuser
USER appuser

# Copia artefatos
COPY --from=build --chown=appuser:appuser /app/publish .

# Healthcheck endpoint exposto
EXPOSE 8080

# Entry point
ENTRYPOINT ["dotnet", "Anne.Ingestion.dll"]
```

### 4.2 Adição ao `docker-compose.yml` (Serviço `anne-core`)

```yaml
services:
  anne-core:
    build:
      context: ./core/src/Anne.Ingestion
      dockerfile: Dockerfile
      args:
        # Revisão/versão injetadas no build (igual ao Dashboard)
        GIT_SHA: ${GIT_SHA:-unknown}
        APP_VERSION: ${ANNE_CORE_VERSION:-1.0.0}
    image: anne-ia/anne-core:${ANNE_CORE_VERSION:-1.0.0}
    container_name: anne-core
    restart: unless-stopped
    env_file:
      - .env
    environment:
      # Configuração via IOptions + Environment Variables
      # RabbitMQ
      RABBITMQ__HOST: rabbitmq
      RABBITMQ__PORT: 5672
      RABBITMQ__USERNAME: root
      RABBITMQ__PASSWORD: ${CHAVE_RABBITMQ_DEFAULT_PASS}
      RABBITMQ__VHOST: /
      RABBITMQ__INBOUND_QUEUE: anne.inbound.raw.q
      RABBITMQ__OUTBOUND_EXCHANGE: anne.direct.work
      RABBITMQ__OUTBOUND_ROUTING_KEY: ai.process
      RABBITMQ__PREFETCH_COUNT: 100
      RABBITMQ__DELIVERY_LIMIT: 3
      # PostgreSQL (via PgBouncer - transaction mode)
      POSTGRES__CONNECTION_STRING: "Host=pgbouncer;Port=6432;Database=anneia;Username=pgbouncer_app;Password=${CHAVE_PGBOUNCER_PASSWORD};Pooling=true;MinPoolSize=2;MaxPoolSize=20;CommandTimeout=30"
      # Redis (DB 0 = compartilhado; usar prefixo anne:)
      REDIS__CONNECTION_STRING: "redis:${REDIS_CONTAINER_PORT},password=${CHAVE_REDIS_PASSWORD},defaultDatabase=0,connectTimeout=5000,syncTimeout=5000"
      # Evolution API
      EVOLUTION_API__BASE_URL: http://evolution-api:8080
      EVOLUTION_API__API_KEY: ${AUTHENTICATION_API_KEY}
      EVOLUTION_API__TIMEOUT_SECONDS: 10
      # Ingestion Options
      INGESTION__BLOCK_TTL_SECONDS: 3600
      INGESTION__RATE_LIMIT_WINDOW_SECONDS: 60
      INGESTION__RATE_LIMIT_MAX_REQUESTS: 10
      INGESTION__RATE_LIMIT_NOTIFY_ENABLED: "true"
      INGESTION__RATE_LIMIT_NOTIFY_MESSAGE: "Você enviou muitas mensagens em pouco tempo. Aguarde um momento antes de continuar."
      INGESTION__ENABLE_IMAGE_PROCESSING: "false"
      INGESTION__ENABLE_AUDIO_TRANSCRIPTION: "false"
      # Observabilidade
      OTEL_EXPORTER_OTLP_ENDPOINT: http://langfuse-web:3000/api/public/otel
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic ${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}"
      OTEL_SERVICE_NAME: anne-core
      ASPNETCORE_ENVIRONMENT: Production
      ASPNETCORE_URLS: http://0.0.0.0:8080
    networks:
      - data_net
      # public_net NÃO necessário (não expõe porta no host)
    depends_on:
      rabbitmq:
        condition: service_healthy
      db-evolution:
        condition: service_healthy
      pgbouncer:
        condition: service_healthy
      redis:
        condition: service_healthy
      evolution-api:
        condition: service_started
    healthcheck:
      test: ["CMD-SHELL", "wget -q --spider http://127.0.0.1:8080/health || exit 1"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 10s
    # Hardening (igual ao Dashboard)
    user: "${DASHBOARD_UID}:${DASHBOARD_GID}"
    security_opt:
      - "no-new-privileges:true"
    cap_drop:
      - ALL
    read_only: true
    tmpfs:
      - /tmp
    mem_limit: 512m
    deploy:
      resources:
        limits:
          cpus: '1'
          memory: 512M
```

### 4.3 Adição ao `.env.example` (Seção dedicada)

```bash
# ==============================================================================
# 17. ANNE CORE — MOTOR DE INGESTÃO .NET (Worker Service)
# ==============================================================================
ANNE_CORE_VERSION=1.0.0

# RabbitMQ (já definidos acima; replicados aqui para documentação do serviço)
# RABBITMQ_HOST=rabbitmq
# RABBITMQ_PORT=5672
# RABBITMQ_USER=root
# RABBITMQ_PASSWORD=${CHAVE_RABBITMQ_DEFAULT_PASS}
# RABBITMQ_VHOST=/

# PostgreSQL via PgBouncer (transaction mode) — usa credenciais já existentes
# POSTGRES_CONNECTION_STRING=Host=pgbouncer;Port=6432;Database=anneia;Username=pgbouncer_app;Password=${CHAVE_PGBOUNCER_PASSWORD}

# Redis — usa instância principal (DB 0) com prefixo anne:
# REDIS_CONNECTION_STRING=redis:6379,password=${CHAVE_REDIS_PASSWORD},defaultDatabase=0

# Evolution API (já definidos)
# EVOLUTION_API_BASE_URL=http://evolution-api:8080
# EVOLUTION_API_KEY=${AUTHENTICATION_API_KEY}

# Ingestion Pipeline Tuning
INGESTION_BLOCK_TTL_SECONDS=3600
INGESTION_RATE_LIMIT_WINDOW_SECONDS=60
INGESTION_RATE_LIMIT_MAX_REQUESTS=10
INGESTION_RATE_LIMIT_NOTIFY_ENABLED=true
INGESTION_RATE_LIMIT_NOTIFY_MESSAGE="Você enviou muitas mensagens em pouco tempo. Aguarde um momento antes de continuar."

# Feature Flags (desabilitadas por padrão = paridade com n8n)
INGESTION_ENABLE_IMAGE_PROCESSING=false
INGESTION_ENABLE_AUDIO_TRANSCRIPTION=false

# Observabilidade (OTel para Langfuse)
OTEL_EXPORTER_OTLP_ENDPOINT=http://langfuse-web:3000/api/public/otel
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic ${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}"
OTEL_SERVICE_NAME=anne-core
```

> **Regra**: `./scripts/sync-env.sh` fará o merge automático preservando valores existentes. As variáveis com `#` são documentação; as reais são injetadas via `environment:` no Compose a partir das já existentes.

---

## 5. Coexistência Segura com o n8n

Durante a migração, **o n8n e o `anne-core` NÃO devem consumir da mesma fila simultaneamente** (race condition, ACK duplo, perda de mensagens).

### Estratégia: **Consumer Tag + Feature Flag + Canary**

| Fase | Ação |
|------|------|
| **1. Preparação** | Adicionar no `definitions.json.template` uma **fila shadow**: `anne.inbound.raw.canary.q` (mesmos argumentos da `anne.inbound.raw.q`), bindada na mesma exchange `evolution` com routing key `messages.upsert.canary`. |
| **2. Evolution API** | Manter `RABBITMQ_EVENTS_MESSAGES_UPSERT=true` na fila principal. Para canary, criar um **webhook separado** ou usar header `x-anne-canary: true` no payload (Evolution API suporta headers custom no RabbitMQ). |
| **3. Deploy Canary** | Subir `anne-core` consumindo **apenas** `anne.inbound.raw.canary.q`. n8n continua na `anne.inbound.raw.q`. Logs estruturados comparados (correlação por `message.id`). |
| **4. Validação** | Métricas: throughput, latência, taxa de erro, divergência de saída (`ai.process`). Mínimo 24h ou 10k msgs sem divergência. |
| **5. Cutover** | 1. Pausar n8n (`docker compose stop n8n n8n-worker`)<br>2. Alterar `anne-core` para consumir `anne.inbound.raw.q` (env var `RABBITMQ__INBOUND_QUEUE`)<br>3. Subir `anne-core` com réplica 2 (se necessário)<br>4. Desativar workflow `ANNE-AI-INGESTION-PRELOAD` no n8n (unpublish). |
| **6. Rollback** | Se falha: subir n8n, apontar `anne-core` de volta para canary queue. Zero perda (mensagens ficam na fila principal). |

### Implementação no Código

```csharp
// Em RabbitMqOptions.cs
public string InboundQueue { get; set; } = "anne.inbound.raw.q"; // Sobrescrita por env var

// Em InboundConsumer.cs
var consumerTag = $"anne-core-{Environment.MachineName}-{Guid.NewGuid():N}";
_channel.BasicQos(prefetchCount: _options.PrefetchCount, global: false);
var consumer = new AsyncEventingBasicConsumer(_channel);
consumer.Received += OnMessageReceived;
_channel.BasicConsume(queue: _options.InboundQueue, autoAck: false, consumerTag: consumerTag, consumer: consumer);
```

---

## 6. Estratégia de Testes

### 6.1 Testes Unitários (`Anne.Ingestion.Tests`)

| Classe | Cenários (mínimos) |
|--------|-------------------|
| `NormalizeContextTests` | • `remoteJid` com `@s.whatsapp.net` → apenas dígitos<br>• `remoteJidAlt` priorizado sobre `remoteJid`<br>• `remoteJid` vazio → `null` + log warning<br>• Extração texto: `conversation`, `extendedTextMessage.text`, `ephemeralMessage.message.conversation`<br>• `fromMe` boolean preservado<br>• `pushName` null/empty handling |
| `HumanInterventionBlockTests` | • `fromMe=true` → SET `anne:block:{jid}` TTL + return Blocked<br>• `fromMe=false` + key exists → return Blocked (silencioso)<br>• `fromMe=false` + key not exists → return Allowed<br>• TTL configurável respeitado |
| `RateLimitTests` | • `INCR` + `EXPIRE` atômico (Lua script)<br>• 1ª req → count=1, TTL=window<br>• N reqs dentro da janela → count=N<br>• Count > limite → return RateLimited + notificação Evolution API<br>• Janela expira → count reseta (nova chave com TTL) |
| `MessageTypeRouterTests` | • `conversation` → RouteToOrchestration<br>• `extendedTextMessage` → RouteToOrchestration<br>• `ephemeralMessage` → RouteToOrchestration<br>• `imageMessage` + flag=false → Discard + log<br>• `audioMessage` + flag=false → Discard + log<br>• Tipo desconhecido → Discard + log |
| `ClienteRepositoryTests` (Testcontainers PG) | • Cliente existe + ativo=true → retorna Cliente<br>• Cliente existe + ativo=false → retorna null + log<br>• Cliente não existe → retorna null + log<br>• Conexão via PgBouncer (transaction mode) |

### 6.2 Testes de Integração (Testcontainers)

```csharp
// Fixture compartilhada
public class IntegrationFixture : IAsyncLifetime
{
    public PostgreSqlContainer Postgres { get; } = new PostgreSqlBuilder()
        .WithImage("pgvector/pgvector:pg15")
        .WithDatabase("anneia")
        .WithUsername("test")
        .WithPassword("test")
        .Build();

    public RedisContainer Redis { get; } = new RedisBuilder()
        .WithImage("redis:7-alpine")
        .Build();

    public RabbitMqContainer RabbitMq { get; } = new RabbitMqBuilder()
        .WithImage("rabbitmq:3-management-alpine")
        .Build();

    public async Task InitializeAsync()
    {
        await Task.WhenAll(Postgres.StartAsync(), Redis.StartAsync(), RabbitMq.StartAsync());
        // Aplicar init.sql no Postgres
        // Declarar topologia RabbitMQ (exchange, queues, bindings)
    }

    public async Task DisposeAsync()
    {
        await Task.WhenAll(Postgres.DisposeAsync(), Redis.DisposeAsync(), RabbitMq.DisposeAsync());
    }
}
```

### 6.3 Smoke Test Docker (`Anne.Ingestion.SmokeTests`)

```csharp
[Fact]
public async Task FullPipeline_HappyPath_PublishesToAiProcess()
{
    // Arrange: subir stack docker-compose (test profile) via Testcontainers DockerCompose
    // ou assumir stack já rodando em CI (GitHub Actions self-hosted)
    
    // 1. Publicar mensagem teste na exchange evolution (routing key messages.upsert)
    // 2. Aguardar consumo pelo anne-core (polling na anne.ai.process.q ou callback)
    // 3. Validar payload de saída em anne.ai.process.q:
    //    - usuario.mensagem == "Olá Anne"
    //    - usuario.remoteJid == "5511999999999"
    //    - cliente.instance == "instancia-teste"
    // 4. Validar ACK (mensagem removida de anne.inbound.raw.q)
    // 5. Validar logs estruturados (correlationId)
}
```

### 6.4 Pipeline de CI/CD (GitHub Actions)

```yaml
# .github/workflows/anne-core.yml
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres: { image: pgvector/pgvector:pg15, env: ..., ports: [5432] }
      redis: { image: redis:7-alpine, ports: [6379] }
      rabbitmq: { image: rabbitmq:3-management-alpine, ports: [5672, 15672] }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-dotnet@v4
        with: { dotnet-version: '9.0.x' }
      - run: dotnet restore core/src/Anne.Ingestion/Anne.Ingestion.csproj
      - run: dotnet build core/src/Anne.Ingestion/Anne.Ingestion.csproj --no-restore -c Release
      - run: dotnet test core/src/Anne.Ingestion.Tests/Anne.Ingestion.Tests.csproj --no-build -c Release --collect:"XPlat Code Coverage"
      - run: dotnet test core/src/Anne.Ingestion.SmokeTests/Anne.Ingestion.SmokeTests.csproj --no-build -c Release
  docker:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: docker build -t anne-ia/anne-core:${{ github.sha }} core/src/Anne.Ingestion
      - run: docker push anne-ia/anne-core:${{ github.sha }}
```

---

## 7. Riscos e Dúvidas Encontrados

| # | Risco / Dúvida | Impacto | Mitigação / Decisão |
|---|----------------|---------|---------------------|
| **R1** | **Conexão PostgreSQL via PgBouncer (transaction mode)**: `Npgsql` com pooling próprio pode conflitar com PgBouncer. | Alto | Usar `Pooling=true;MinPoolSize=2;MaxPoolSize=20` no Npgsql + `CommandTimeout=30`. Testar com `Enlist=false` se houver problemas de transação distribuída. Validar no smoke test. |
| **R2** | **RabbitMQ Quorum Queues + Manual ACK**: Se o processo crashar após processar mas antes do ACK, a mensagem volta com `x-delivery-limit` decrementado. Após 3 tentativas → DLQ. | Médio | Implementar **idempotência no pipeline**: `chave_idempotencia` baseada em `message.id` (WhatsApp message key) armazenada em Redis com TTL 24h. Se duplicada → ACK imediato sem reprocessar. |
| **R3** | **Evolution API `messageType` values**: O n8n workflow usa `messageType` vindo do payload. Precisa mapear exatamente os valores da Evolution API v2.3.8. | Alto | Documentar enum `MessageType` com todos os valores reais (`conversation`, `extendedTextMessage`, `ephemeralMessage`, `imageMessage`, `audioMessage`, `videoMessage`, `documentMessage`, `stickerMessage`, `locationMessage`, `contactMessage`, `reactionMessage`, `pollMessage`, etc.). Tratar `default` como `Other` → log + discard. |
| **R4** | **Extração de texto de `ephemeralMessage`**: Estrutura aninhada `message.ephemeralMessage.message.<innerType>.<text>`. | Médio | Implementar `MessageTextExtractor` com pattern matching recursivo no JSON `message` (usar `JsonNode` / `JsonElement` para navegação segura). Testes com payloads reais capturados. |
| **R5** | **Rate Limit Redis - Race Condition no `EXPIRE`**: `INCR` + `EXPIRE` não atômicos → flood pode resetar TTL indefinidamente. | Alto | **Obrigatório**: Lua script atômico `local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return c;`. `StackExchange.Redis` suporta `ScriptEvaluateAsync`. |
| **R6** | **Notificação Rate Limit via Evolution API**: Chamada HTTP síncrona no pipeline pode travar o consumidor se a Evolution API estiver lenta. | Médio | `Fire-and-forget` com `Task.Run` + `IHttpClientFactory` + Polly timeout 5s. Não aguardar resposta. Logar falha mas não bloquear ACK. |
| **R7** | **Feature Flags `imageMessage` / `audioMessage`**: No n8n estão desabilitados (nós desativados). No C# devem vir desligadas por default. | Baixo | `IngestionOptions.EnableImageProcessing = false`, `EnableAudioTranscription = false`. Preparar interfaces `IImageProcessor`, `IAudioTranscriber` para futura implementação. |
| **R8** | **Observabilidade OpenTelemetry**: O stack usa Langfuse v4 com OTel. Precisa configurar `ActivitySource` e exportar para `http://langfuse-web:3000/api/public/otel`. | Médio | Adicionar `OpenTelemetry.Extensions.Hosting`, configurar `OtlpExporter` com headers `Authorization: Basic <public>:<secret>`. Instrumentar pipeline steps com `Activity`. |
| **R9** | **Healthchecks**: Docker healthcheck usa `wget /health`. ASP.NET Core healthchecks expõem `/health`, `/health/ready`, `/health/live`. | Baixo | `MapHealthChecks("/health")` + `MapHealthChecks("/health/ready", new() { Predicate = _ => true })` + custom checks (RabbitMQ, PG, Redis). |
| **R10** | **Variáveis de Ambiente - Nomenclatura**: O padrão do repo usa `__` (duplo underscore) para nested config no Compose (`RABBITMQ__HOST`). `IConfiguration` do .NET lê `__` como `:`. | Baixo | Confirmar: `environment: RABBITMQ__HOST=rabbitmq` → `Configuration["RabbitMq:Host"]` funciona nativamente. Usar `Binder` nas `IOptions`. |
| **R11** | **Non-root User UID/GID**: Dockerfile usa `UID 10001` (igual ao Dashboard). Verificar se `appuser` consegue ler `/app` e escrever em `/tmp`. | Baixo | `chown -R 10001:10001 /app` no build stage. `tmpfs: /tmp` no Compose garante escrita. |
| **R12** | **Cutover n8n → anne-core**: Janela de transição sem perda de mensagens. | Crítico | Estratégia Canary (Seção 5) validada em staging antes de produção. Rollback documentado. |
| **R13** | **LGPD / Auditoria**: O pipeline lê `clientes` e escreve em Redis. Precisa de logs de auditoria estruturados (correlationId, cliente_id). | Médio | Injetar `ILogger<IngestionPipeline>` com `LogInformation("Ingestion completed", new { correlationId, clienteId, remoteJid, messageType, durationMs, outcome })`. Não logar conteúdo da mensagem (PII). |
| **R14** | **Versão .NET**: Repo não tem `global.json`. Fixar SDK 9.0.x no `global.json` e no Dockerfile. | Baixo | Criar `core/global.json` com `"sdk": { "version": "9.0.100", "rollForward": "latestFeature" }`. |
| **R15** | **Central Package Management**: Repo não usa `Directory.Packages.props`. Adicionar para consistência. | Baixo | Criar `core/Directory.Packages.props` com todas as versões. `nuget.config` apontando para `nuget.org`. |

---

## 8. Entregáveis e Critérios de Aceitação

| Entregável | Critério de Pronto |
|------------|-------------------|
| `core/src/Anne.Ingestion/` (projeto completo) | `dotnet build -c Release` passa; `dotnet publish` gera artefato < 50MB. |
| `Dockerfile` multi-stage | Imagem final < 100MB (alpine + trimmed); roda como non-root; healthcheck responde 200 em `/health`. |
| `docker-compose.yml` (serviço `anne-core`) | `docker compose up -d anne-core` sobe saudável; logs mostram conexão RabbitMQ, PG, Redis, Evolution API. |
| `.env.example` atualizado | `./scripts/sync-env.sh --diff` mostra apenas as novas chaves do core (sem divergências). |
| Testes unitários (`Anne.Ingestion.Tests`) | `dotnet test` → 100% pass; cobertura ≥ 80% nas regras de negócio (normalização, block, rate limit, router). |
| Testes integração (Testcontainers) | `dotnet test` com containers reais passa; valida repositório PG, Redis, RabbitMQ. |
| Smoke test Docker (`Anne.Ingestion.SmokeTests`) | Pipeline ponta-a-ponta: publica na `evolution` → consome `anne.inbound.raw.q` → publica `ai.process` com contrato JSON correto. |
| Documentação `README.core.md` | Instalação, configuração, troubleshooting, cutover n8n. |
| `CHANGELOG.md` atualizado | Entrada `## [Unreleased] - feat: anne-core ingestion module`. |
| `README.md` raiz atualizado | Tabela de serviços inclui `anne-core` (porta 8080 interna, healthcheck, redes). |

---

## 9. Próximos Passos (Pós-Entrega Deste Plano)

1. **Aprovação do Plano** → Owner valida arquitetura, pacotes, estratégia Docker, coexistência n8n.
2. **Criação da Branch** → `git checkout dev && git checkout -b feat/anne-core-ingestion`
3. **Scaffold Inicial** → `dotnet new sln -n Anne.Core` + `dotnet new worker -n Anne.Ingestion` + estrutura de pastas.
4. **Implementação por Slices Verticais**:
   - Slice 1: Configuração + DI + Healthchecks + Dockerfile
   - Slice 2: RabbitMQ Consumer + Manual ACK + DLQ handling
   - Slice 3: PostgreSQL Repository (Cliente) + Testcontainers
   - Slice 4: Redis Block Store + Rate Limiter (Lua script)
   - Slice 5: Pipeline Steps (Validate → Normalize → Block → RateLimit → Route)
   - Slice 6: Outbound Publisher (anne.direct.work / ai.process)
   - Slice 7: Evolution API Client (notificação rate-limit)
   - Slice 8: Feature Flags + Image/Audio stubs
   - Slice 9: OpenTelemetry + Logs Estruturados
   - Slice 10: Testes Unitários + Integração + Smoke
   - Slice 11: Docker Compose Integration + Canary Deploy
5. **Code Review** → `code-reviewer` subagent + `typescript-reviewer` (não aplica, mas `dotnet-format` + `analyze`).
6. **Merge para `dev`** → `git commit -m "feat(core): add anne-core ingestion module"` + `README.md` + `CHANGELOG.md` + `.env.example` sync.
7. **Deploy Canary** → Validar 24h em staging.
8. **Cutover Produção** → Pausar n8n workflow, apontar `anne-core` para fila principal.

---

## 10. Referências de Arquivos do Repositório (para o Implementador)

| Arquivo | Seção Relevante |
|---------|-----------------|
| `AGENTS.md` | §1 Regras operacionais, §3 Mapa de arquivos |
| `docker-compose.yml` | Serviços: `rabbitmq`, `db-evolution`, `pgbouncer`, `redis`, `evolution-api`, `dashboard` (padrão hardening) |
| `.env.example` | Seções 2, 3, 4, 5, 7, 8, 9, 11, 14, 15 (variáveis existentes a reutilizar) |
| `setup/postgres/init.sql` | Tabela `clientes` (linhas 157-177), `Instance` (280-298), alinhamento 1:1 (305-330) |
| `setup/rabbitmq/definitions.json.template` | Filas: `anne.inbound.raw.q` (57-66), `anne.ai.process.q` (69-78); Exchanges: `anne.direct.work` (37-43), `anne.direct.dlx` (46-52); Bindings: `evolution → anne.inbound.raw.q` (142-165), `anne.direct.work → anne.ai.process.q` (175-180) |
| `scripts/sync-env.sh` | Lógica de merge não-destrutivo, geração de senhas Base62 |
| `README.md` | §2.1 Portas, §2.2 Nginx/PgBouncer, §3 Gestão .env |

---

**Fim do Plano Técnico** — Aguardando aprovação para iniciar implementação na branch `feat/anne-core-ingestion`.