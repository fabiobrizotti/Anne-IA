using Anne.Ingestion.Configuration;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class MessageTypeRouterStep : IPipelineStep
{
    private readonly IngestionOptions _options;
    private readonly ILogger<MessageTypeRouterStep> _logger;

    public MessageTypeRouterStep(
        IOptions<IngestionOptions> options,
        ILogger<MessageTypeRouterStep> logger)
    {
        _options = options.Value;
        _logger = logger;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        var messageType = context.NormalizedContext?.MessageType ?? "Unknown";
        
        // Log message type for routing decisions
        _logger.LogInformation("Message type determined: {MessageType} for message {MessageId}",
            messageType, context.Message.Data.Id.Id);

        // Could add routing logic here based on message type
        // For now, just continue
        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }
}