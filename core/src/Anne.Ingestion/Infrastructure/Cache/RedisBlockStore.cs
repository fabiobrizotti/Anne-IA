using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StackExchange.Redis;

namespace Anne.Ingestion.Infrastructure.Cache;

public sealed class RedisBlockStore : IBlockStore, IAsyncDisposable
{
    private readonly RedisOptions _options;
    private readonly ILogger<RedisBlockStore> _logger;
    private ConnectionMultiplexer? _redis;
    private IDatabase? _db;
    private bool _disposed;

    public RedisBlockStore(IOptions<RedisOptions> options, ILogger<RedisBlockStore> logger)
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
        _logger.LogInformation("Redis connection established for BlockStore");
    }

    public async Task<bool> IsBlockedAsync(string remoteJid, CancellationToken cancellationToken = default)
    {
        await EnsureConnectedAsync(cancellationToken);
        var key = $"{_options.InstanceName}block:{remoteJid}";
        return await _db!.KeyExistsAsync(key);
    }

    public async Task AddToBlockListAsync(string remoteJid, TimeSpan? ttl = null, CancellationToken cancellationToken = default)
    {
        await EnsureConnectedAsync(cancellationToken);
        var key = $"{_options.InstanceName}block:{remoteJid}";
        var expiry = ttl ?? TimeSpan.FromSeconds(_options.DefaultTtlSeconds);
        await _db!.StringSetAsync(key, "1", expiry);
        _logger.LogInformation("Added {RemoteJid} to block list with TTL {Ttl}", remoteJid, expiry);
    }

    public async Task RemoveFromBlockListAsync(string remoteJid, CancellationToken cancellationToken = default)
    {
        await EnsureConnectedAsync(cancellationToken);
        var key = $"{_options.InstanceName}block:{remoteJid}";
        await _db!.KeyDeleteAsync(key);
        _logger.LogInformation("Removed {RemoteJid} from block list", remoteJid);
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