using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Domain.Events;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;

namespace Anne.Ingestion.Pipeline;

public sealed class IngestionPipeline
{
    private readonly IEnumerable<IPipelineStep> _steps;
    private readonly ILogger<IngestionPipeline> _logger;

    public IngestionPipeline(IEnumerable<IPipelineStep> steps, ILogger<IngestionPipeline> logger)
    {
        _steps = steps;
        _logger = logger;
    }

    public async Task ProcessAsync(MessageReceivedEvent evt, CancellationToken cancellationToken = default)
    {
        var context = new PipelineContext
        {
            Message = evt.Message,
            CorrelationId = evt.CorrelationId
        };

        using var scope = _logger.BeginScope(new Dictionary<string, object>
        {
            ["correlationId"] = evt.CorrelationId,
            ["instance"] = evt.Message.Instance,
            ["messageId"] = evt.Message.Data.Id.Id
        });

        _logger.LogInformation("Starting pipeline for message {MessageId} from instance {Instance}",
            evt.Message.Data.Id.Id, evt.Message.Instance);

        foreach (var step in _steps)
        {
            var stepName = step.GetType().Name;
            var stopwatch = System.Diagnostics.Stopwatch.StartNew();

            try
            {
                var result = await step.ExecuteAsync(context, cancellationToken);

                stopwatch.Stop();

                if (!result.Success)
                {
                    _logger.LogError("Pipeline step {Step} failed: {Reason} (took {Elapsed}ms)",
                        stepName, result.Reason, stopwatch.ElapsedMilliseconds);
                    return;
                }

                if (!result.ShouldContinue)
                {
                    _logger.LogInformation("Pipeline stopped at {Step}: {Reason} (took {Elapsed}ms)",
                        stepName, result.Reason, stopwatch.ElapsedMilliseconds);
                    return;
                }

                _logger.LogDebug("Pipeline step {Step} completed (took {Elapsed}ms)", stepName, stopwatch.ElapsedMilliseconds);
            }
            catch (Exception ex)
            {
                stopwatch.Stop();
                _logger.LogError(ex, "Pipeline step {Step} threw exception (took {Elapsed}ms)", stepName, stopwatch.ElapsedMilliseconds);
                return;
            }
        }

        _logger.LogInformation("Pipeline completed successfully for message {MessageId}", evt.Message.Data.Id.Id);
    }
}