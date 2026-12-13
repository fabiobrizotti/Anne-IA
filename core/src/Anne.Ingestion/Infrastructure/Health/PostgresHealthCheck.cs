using Anne.Ingestion.Configuration;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Anne.Ingestion.Infrastructure.Health;

public sealed class PostgresHealthCheck : IHealthCheck
{
    private readonly PostgresOptions _options;

    public PostgresHealthCheck(IOptions<PostgresOptions> options)
    {
        _options = options.Value;
    }

    public async Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken cancellationToken = default)
    {
        try
        {
            await using var conn = new NpgsqlConnection(_options.GetConnectionString());
            await conn.OpenAsync(cancellationToken);
            return HealthCheckResult.Healthy("PostgreSQL connection successful");
        }
        catch (Exception ex)
        {
            return HealthCheckResult.Unhealthy("PostgreSQL connection failed", ex);
        }
    }
}