using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class RateLimitStep : IPipelineStep
{
    private readonly IRateLimiter _rateLimiter;
    private readonly IngestionOptions _options;
    private readonly ILogger<RateLimitStep> _logger;

    public RateLimitStep(
        IRateLimiter rateLimiter,
        IOptions<IngestionOptions> options,
        ILogger<RateLimitStep> logger)
    {
        _rateLimiter = rateLimiter;
        _options = options.Value;
        _logger = logger;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        var remoteJid = context.Message.Data.Id.Id ?? string.Empty;
        
        if (string.IsNullOrWhiteSpace(remoteJid))
        {
            _logger.LogWarning("Message has no remote JID, skipping rate limit");
            return new PipelineStepResult { Success = true, ShouldContinue = true };
        }

        var acquired = await _rateLimiter.TryAcquireAsync(
            remoteJid, 
            _options.RateLimitPerMinute, 
            TimeSpan.FromMinutes(1), 
            cancellationToken);

        if (!acquired)
        {
            _logger.LogWarning("Rate limit exceeded for {RemoteJid}", remoteJid);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Rate limit exceeded for {remoteJid}" 
            };
        }

        _logger.LogDebug("Rate limit check passed for {RemoteJid}", remoteJid);
        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }
}