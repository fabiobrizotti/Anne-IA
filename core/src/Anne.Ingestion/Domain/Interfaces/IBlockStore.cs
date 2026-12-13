namespace Anne.Ingestion.Domain.Interfaces;

public interface IBlockStore : IAsyncDisposable
{
    Task<bool> IsBlockedAsync(string remoteJid, CancellationToken cancellationToken = default);
    Task AddToBlockListAsync(string remoteJid, TimeSpan? ttl = null, CancellationToken cancellationToken = default);
    Task RemoveFromBlockListAsync(string remoteJid, CancellationToken cancellationToken = default);
}