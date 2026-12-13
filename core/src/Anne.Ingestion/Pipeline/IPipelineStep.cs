using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Domain.Events;

namespace Anne.Ingestion.Pipeline;

public sealed class PipelineContext
{
    public InboundMessage Message { get; set; } = new();
    public string CorrelationId { get; set; } = string.Empty;
    public NormalizedContext? NormalizedContext { get; set; }
    public Dictionary<string, object> Metadata { get; set; } = new();
}

public sealed class PipelineStepResult
{
    public bool Success { get; set; }
    public bool ShouldContinue { get; set; } = true;
    public string? Reason { get; set; }
}

public interface IPipelineStep
{
    Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default);
}