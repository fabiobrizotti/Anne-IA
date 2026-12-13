using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;
using System.Text.Json;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class NormalizeContextStep : IPipelineStep
{
    private readonly IMessageRouter _messageRouter;
    private readonly ILogger<NormalizeContextStep> _logger;

    public NormalizeContextStep(IMessageRouter messageRouter, ILogger<NormalizeContextStep> logger)
    {
        _messageRouter = messageRouter;
        _logger = logger;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        var message = context.Message;
        var messageType = _messageRouter.Route(message);

        // RawMessage contains the Evolution API message content (e.g., { "conversation": "text" } or { "imageMessage": { "caption": "..." } })
        var rawMessage = message.RawMessage;

        var normalized = new NormalizedContext
        {
            Instance = message.Instance,
            RemoteJid = message.Data.RemoteJid ?? string.Empty,
            FromMe = message.Data.FromMe ?? "false",
            MessageTimestamp = message.Data.MessageTimestamp,
            MessageType = messageType.ToString(),
            RawMessage = rawMessage,
            Metadata = new Dictionary<string, object>
            {
                ["messageId"] = message.Data.Id.Id ?? string.Empty,
                ["fromMe"] = message.Data.FromMe ?? "false"
            }
        };

        // Extract text content based on message type from Evolution API message structure
        normalized.Text = ExtractText(rawMessage, messageType);

        context.NormalizedContext = normalized;

        _logger.LogDebug("Normalized context for message {MessageId} as {MessageType}", 
            message.Data.Id.Id, messageType);

        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }

    private static string ExtractText(JsonElement messageJson, MessageType messageType)
    {
        try
        {
            if (messageJson.ValueKind == JsonValueKind.Undefined)
            {
                return string.Empty;
            }

            // Evolution API message structure varies by type:
            // Text: { "conversation": "text" }
            // Image: { "imageMessage": { "caption": "...", "url": "..." } }
            // Video: { "videoMessage": { "caption": "...", "url": "..." } }
            // Document: { "documentMessage": { "caption": "...", "url": "..." } }
            // Audio: { "audioMessage": { "seconds": ..., "url": "..." } }
            
            return messageType switch
            {
                MessageType.Text => messageJson.TryGetProperty("conversation", out var conv) ? conv.GetString() ?? string.Empty : string.Empty,
                MessageType.Image => messageJson.TryGetProperty("imageMessage", out var img) && img.TryGetProperty("caption", out var imgCap) ? imgCap.GetString() ?? string.Empty : string.Empty,
                MessageType.Video => messageJson.TryGetProperty("videoMessage", out var vid) && vid.TryGetProperty("caption", out var vidCap) ? vidCap.GetString() ?? string.Empty : string.Empty,
                MessageType.Document => messageJson.TryGetProperty("documentMessage", out var doc) && doc.TryGetProperty("caption", out var docCap) ? docCap.GetString() ?? string.Empty : string.Empty,
                _ => string.Empty
            };
        }
        catch
        {
            return string.Empty;
        }
    }
}