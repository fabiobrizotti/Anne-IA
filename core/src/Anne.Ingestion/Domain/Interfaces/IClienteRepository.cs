using Anne.Ingestion.Domain.Models;

namespace Anne.Ingestion.Domain.Interfaces;

public interface IClienteRepository
{
    Task<Cliente?> GetByInstanceAsync(string instance, CancellationToken cancellationToken = default);
    Task<Cliente?> GetByRemoteJidAsync(string remoteJid, CancellationToken cancellationToken = default);
}