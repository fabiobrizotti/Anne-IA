using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class HumanInterventionBlockStep : IPipelineStep
{
    private readonly IBlockStore _blockStore;
    private readonly IngestionOptions _options;
    private readonly ILogger<HumanInterventionBlockStep> _logger;

    public HumanInterventionBlockStep(
        IBlockStore blockStore,
        IOptions<IngestionOptions> options,
        ILogger<HumanInterventionBlockStep> logger)
    {
        _blockStore = blockStore;
        _options = options.Value;
        _logger = logger;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        var remoteJid = context.Message.Data.Id.Id ?? string.Empty;
        
        if (string.IsNullOrWhiteSpace(remoteJid))
        {
            _logger.LogWarning("Message has no remote JID, skipping block check");
            return new PipelineStepResult { Success = true, ShouldContinue = true };
        }

        // Check configured block list
        if (_options.HumanInterventionBlockList.Contains(remoteJid))
        {
            _logger.LogWarning("Remote JID {RemoteJid} is in configured block list", remoteJid);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Remote JID {remoteJid} is blocked" 
            };
        }

        // Check Redis block store
        var isBlocked = await _blockStore.IsBlockedAsync(remoteJid, cancellationToken);
        if (isBlocked)
        {
            _logger.LogWarning("Remote JID {RemoteJid} is blocked in Redis", remoteJid);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Remote JID {remoteJid} is blocked" 
            };
        }

        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }
}