using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.Logging;

namespace Anne.Ingestion.Pipeline.Steps;

public sealed class ValidateClienteStep : IPipelineStep
{
    private readonly IClienteRepository _clienteRepository;
    private readonly ILogger<ValidateClienteStep> _logger;

    public ValidateClienteStep(IClienteRepository clienteRepository, ILogger<ValidateClienteStep> logger)
    {
        _clienteRepository = clienteRepository;
        _logger = logger;
    }

    public async Task<PipelineStepResult> ExecuteAsync(PipelineContext context, CancellationToken cancellationToken = default)
    {
        var instance = context.Message.Instance;
        
        if (string.IsNullOrWhiteSpace(instance))
        {
            _logger.LogWarning("Message has no instance, skipping client validation");
            return new PipelineStepResult { Success = true, ShouldContinue = true };
        }

        var cliente = await _clienteRepository.GetByInstanceAsync(instance, cancellationToken);

        if (cliente is null)
        {
            _logger.LogWarning("Client not found for instance {Instance}", instance);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Client not found for instance {instance}" 
            };
        }

        if (!cliente.Ativo)
        {
            _logger.LogWarning("Client {Instance} is inactive", instance);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Client {instance} is inactive" 
            };
        }

        if (cliente.Bloqueado)
        {
            _logger.LogWarning("Client {Instance} is blocked", instance);
            return new PipelineStepResult 
            { 
                Success = false, 
                ShouldContinue = false, 
                Reason = $"Client {instance} is blocked" 
            };
        }

        // Store cliente in context metadata for downstream steps
        context.Metadata["cliente"] = cliente;

        _logger.LogDebug("Client {Instance} validated successfully", instance);
        return new PipelineStepResult { Success = true, ShouldContinue = true };
    }
}