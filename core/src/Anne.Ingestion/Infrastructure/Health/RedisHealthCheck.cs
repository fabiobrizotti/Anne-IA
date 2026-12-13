using Anne.Ingestion.Configuration;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace Anne.Ingestion.Infrastructure.Health;

public sealed class RedisHealthCheck : IHealthCheck
{
    private readonly RedisOptions _options;

    public RedisHealthCheck(IOptions<RedisOptions> options)
    {
        _options = options.Value;
    }

    public async Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken cancellationToken = default)
    {
        try
        {
            using var redis = await ConnectionMultiplexer.ConnectAsync(_options.ConnectionString);
            var db = redis.GetDatabase();
            var result = await db.PingAsync();
            return HealthCheckResult.Healthy($"Redis ping: {result}ms");
        }
        catch (Exception ex)
        {
            return HealthCheckResult.Unhealthy("Redis connection failed", ex);
        }
    }
}