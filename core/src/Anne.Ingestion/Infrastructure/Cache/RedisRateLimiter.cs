using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace Anne.Ingestion.Infrastructure.Cache;

public sealed class RedisRateLimiter : IRateLimiter, IAsyncDisposable
{
    private readonly RedisOptions _options;
    private readonly ILogger<RedisRateLimiter> _logger;
    private ConnectionMultiplexer? _redis;
    private IDatabase? _db;
    private bool _disposed;

    // Lua script for atomic INCR + EXPIRE (only sets EXPIRE on first request)
    // Returns current count
    // Uses positional arrays for KEYS/ARGV to ensure proper binding
    private const string RateLimitScript = """
        local current = redis.call('INCR', KEYS[1])
        if current == 1 then
            redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
        end
        return current
        """;

    public RedisRateLimiter(IOptions<RedisOptions> options, ILogger<RedisRateLimiter> logger)
    {
        _options = options.Value;
        _logger = logger;
    }

    private async Task EnsureConnectedAsync(CancellationToken cancellationToken = default)
    {
        if (_redis is { IsConnected: true })
        {
            return;
        }

        _redis = await ConnectionMultiplexer.ConnectAsync(_options.ConnectionString);
        _db = _redis.GetDatabase();
        _logger.LogInformation("Redis connection established for RateLimiter");
    }

    public async Task<bool> TryAcquireAsync(string key, int limit, TimeSpan window, CancellationToken cancellationToken = default)
    {
        await EnsureConnectedAsync(cancellationToken);
        
        var fullKey = $"{_options.InstanceName}ratelimit:{key}";
        // Ensure at least 1 second window
        var windowSeconds = Math.Max(1L, (long)Math.Ceiling(window.TotalSeconds));
        
        var result = await _db!.ScriptEvaluateAsync(
            RateLimitScript,
            new RedisKey[] { fullKey },
            new RedisValue[] { windowSeconds });

        var currentCount = (long)result!;
        
        _logger.LogDebug("Rate limit check for {Key}: {Current}/{Limit}", key, currentCount, limit);
        
        return currentCount <= limit;
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;

        if (_redis is not null)
        {
            await _redis.DisposeAsync();
            _redis = null;
            _db = null;
        }
    }
}