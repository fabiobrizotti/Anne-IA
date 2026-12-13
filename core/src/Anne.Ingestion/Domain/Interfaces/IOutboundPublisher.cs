using Anne.Ingestion.Domain.Models;

namespace Anne.Ingestion.Domain.Interfaces;

public interface IOutboundPublisher : IAsyncDisposable
{
    Task PublishAsync(string routingKey, object message, CancellationToken cancellationToken = default);
    Task InitializeAsync(CancellationToken cancellationToken = default);
}