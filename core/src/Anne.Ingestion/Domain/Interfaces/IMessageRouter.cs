using Anne.Ingestion.Domain.Models;

namespace Anne.Ingestion.Domain.Interfaces;

public interface IMessageRouter
{
    MessageType Route(InboundMessage message);
}