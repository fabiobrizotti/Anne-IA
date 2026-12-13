# ============================================================
# STAGE 1: Build (SDK)
# ============================================================
FROM mcr.microsoft.com/dotnet/sdk:8.0-alpine AS build
WORKDIR /src

# Install git for version info (optional)
RUN apk add --no-cache git

# Cache de dependências - copy solution and project files first
COPY ["Anne.Core.sln", "."]
COPY ["Directory.Packages.props", "."]
COPY ["nuget.config", "."]
COPY ["src/Anne.Ingestion/Anne.Ingestion.csproj", "src/Anne.Ingestion/"]
COPY ["src/Anne.Ingestion.Tests/Anne.Ingestion.Tests.csproj", "src/Anne.Ingestion.Tests/"]

# Restore dependencies (only the main project, not tests for smaller image)
RUN dotnet restore "src/Anne.Ingestion/Anne.Ingestion.csproj"

# Copy source code
COPY ["src/", "src/"]

# Build and publish
WORKDIR "/src/src/Anne.Ingestion"
RUN dotnet publish "Anne.Ingestion.csproj" \
    -c Release \
    -o /app/publish \
    --no-restore \
    -p:InvariantGlobalization=true

# ============================================================
# STAGE 2: Runtime (ASP.NET Core Runtime)
# ============================================================
FROM mcr.microsoft.com/dotnet/aspnet:8.0-alpine AS runtime
WORKDIR /app

# Install wget for healthcheck
RUN apk add --no-cache wget

# Non-root user (UID 10001 = DASHBOARD_UID for consistency)
RUN adduser -u 10001 -D -H appuser
USER appuser

# Copy published artifacts
COPY --from=build --chown=appuser:appuser /app/publish .

# Healthcheck endpoint
EXPOSE 8080

# Environment
ENV ASPNETCORE_URLS=http://0.0.0.0:8080
ENV ASPNETCORE_ENVIRONMENT=Production

# Entry point
ENTRYPOINT ["dotnet", "Anne.Ingestion.dll"]