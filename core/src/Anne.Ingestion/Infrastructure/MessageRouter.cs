using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Microsoft.Extensions.Options;

namespace Anne.Ingestion.Infrastructure;

public sealed class MessageRouter : IMessageRouter
{
    private readonly IngestionOptions _options;

    public MessageRouter(IOptions<IngestionOptions> options)
    {
        _options = options.Value;
    }

    public MessageType Route(InboundMessage message)
    {
        if (message.Data?.Id?.Id is null)
        {
            return MessageType.Unknown;
        }

        var messageType = message.Type?.ToLowerInvariant() ?? string.Empty;
        
        return messageType switch
        {
            "text" or "conversation" => MessageType.Text,
            "image" => MessageType.Image,
            "audio" or "ptt" => MessageType.Audio,
            "video" => MessageType.Video,
            "document" => MessageType.Document,
            "location" => MessageType.Location,
            "contact" => MessageType.Contact,
            "reaction" => MessageType.Reaction,
            "sticker" => MessageType.Sticker,
            _ => MessageType.Unknown
        };
    }
}