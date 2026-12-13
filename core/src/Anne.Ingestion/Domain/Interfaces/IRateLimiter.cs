namespace Anne.Ingestion.Domain.Interfaces;

public interface IRateLimiter : IAsyncDisposable
{
    Task<bool> TryAcquireAsync(string key, int limit, TimeSpan window, CancellationToken cancellationToken = default);
}