using Anne.Ingestion.Domain.Models;

namespace Anne.Ingestion.Domain.Events;

public sealed record MessageReceivedEvent(
    string CorrelationId,
    InboundMessage Message,
    DateTimeOffset ReceivedAt
);