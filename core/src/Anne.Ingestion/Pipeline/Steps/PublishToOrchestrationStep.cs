using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using System.Text.Json;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class PublishToOrchestrationStep : IPipelineStep
{
    private readonly IOutboundPublisher _publisher;
    private readonly ILogger<PublishToOrchestrationStep> _logger;
    private readonly RabbitMqOptions _rabbitMqOptions;

    public PublishToOrchestrationStep(
        IOutboundPublisher publisher,
        ILogger<PublishToOrchestrationStep> logger,
        IOptions<RabbitMqOptions> rabbitMqOptions)
    {
        _publisher = publisher;
        _logger = logger;
        _rabbitMqOptions = rabbitMqOptions.Value;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        if (context.NormalizedContext is null)
        {
            _logger.LogWarning("No normalized context to publish");
            return new PipelineStepResult { Success = true, ShouldContinue = true };
        }

        // Retrieve cliente from context metadata (set by ValidateClienteStep)
        var cliente = context.Metadata.TryGetValue("cliente", out var clienteObj) 
            ? clienteObj as Cliente 
            : null;

        // Extract only digits from remoteJid (remove @s.whatsapp.net)
        var remoteJidDigits = ExtractDigits(context.NormalizedContext.RemoteJid);

        // Get pushName from the message (captured from Evolution API payload)
        var pushName = context.Message.PushName ?? string.Empty;

        var payload = new
        {
            usuario = new
            {
                mensagem = context.NormalizedContext.Text ?? string.Empty,
                remoteJid = remoteJidDigits,
                id = context.Message.Data.Id.Id,
                pushName = pushName
            },
            cliente = new
            {
                instance = context.NormalizedContext.Instance,
                instanceID = cliente?.Id ?? string.Empty,
                telefone = cliente?.Telefone ?? string.Empty
            }
        };

        // Use the configured routing key (default: "ai.process")
        var routingKey = _rabbitMqOptions.OutboundRoutingKey;

        await _publisher.PublishAsync(routingKey, payload, cancellationToken);

        _logger.LogInformation("Published message {MessageId} to orchestration queue with routing key {RoutingKey}", 
            context.Message.Data.Id.Id, routingKey);

        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }

    private static string ExtractDigits(string input)
    {
        if (string.IsNullOrWhiteSpace(input))
            return string.Empty;
        
        return new string(input.Where(char.IsDigit).ToArray());
    }
}