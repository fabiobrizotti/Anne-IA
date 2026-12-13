using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Infrastructure;
using Anne.Ingestion.Infrastructure.Cache;
using Anne.Ingestion.Infrastructure.Health;
using Anne.Ingestion.Infrastructure.Http;
using Anne.Ingestion.Infrastructure.Messaging;
using Anne.Ingestion.Infrastructure.Persistence;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Http.Resilience;
using Microsoft.Extensions.Options;
using Polly;

namespace Anne.Ingestion.Extensions;

public static class ServiceCollectionExtensions
{
    public static IServiceCollection AddIngestionServices(this IServiceCollection services, IConfiguration configuration)
    {
        // Options
        services.Configure<RabbitMqOptions>(configuration.GetSection(RabbitMqOptions.SectionName));
        services.Configure<PostgresOptions>(configuration.GetSection(PostgresOptions.SectionName));
        services.Configure<RedisOptions>(configuration.GetSection(RedisOptions.SectionName));
        services.Configure<EvolutionApiOptions>(configuration.GetSection(EvolutionApiOptions.SectionName));
        services.Configure<IngestionOptions>(configuration.GetSection(IngestionOptions.SectionName));

        // Validators
        services.AddSingleton<IValidateOptions<RabbitMqOptions>, RabbitMqOptionsValidator>();
        services.AddSingleton<IValidateOptions<PostgresOptions>, PostgresOptionsValidator>();
        services.AddSingleton<IValidateOptions<RedisOptions>, RedisOptionsValidator>();
        services.AddSingleton<IValidateOptions<EvolutionApiOptions>, EvolutionApiOptionsValidator>();
        services.AddSingleton<IValidateOptions<IngestionOptions>, IngestionOptionsValidator>();

        // Infrastructure - Singletons for connection managers and caches
        services.AddSingleton<RabbitMqConnectionManager>();
        services.AddSingleton<IBlockStore, RedisBlockStore>();
        services.AddSingleton<IRateLimiter, RedisRateLimiter>();
        services.AddSingleton<IMessageRouter, MessageRouter>();
        services.AddSingleton<IOutboundPublisher, OutboundPublisher>();
        services.AddSingleton<IEvolutionApiClient, EvolutionApiClient>();

        // Scoped for per-message dependencies
        services.AddScoped<IClienteRepository, ClienteRepository>();

        // HTTP Client with resilience
        services.AddHttpClient<IEvolutionApiClient, EvolutionApiClient>()
            .AddStandardResilienceHandler(options =>
            {
                options.Retry.MaxRetryAttempts = 3;
                options.Retry.Delay = TimeSpan.FromSeconds(1);
                options.Retry.BackoffType = DelayBackoffType.Exponential;
                options.CircuitBreaker.SamplingDuration = TimeSpan.FromSeconds(30);
                options.CircuitBreaker.MinimumThroughput = 10;
                options.TotalRequestTimeout.Timeout = TimeSpan.FromSeconds(10);
            });

        // Pipeline steps (order matters!) - Scoped to avoid captive dependency
        services.AddScoped<IPipelineStep, ValidateClienteStep>();
        services.AddScoped<IPipelineStep, NormalizeContextStep>();
        services.AddScoped<IPipelineStep, HumanInterventionBlockStep>();
        services.AddScoped<IPipelineStep, RateLimitStep>();
        services.AddScoped<IPipelineStep, MessageTypeRouterStep>();
        services.AddScoped<IPipelineStep, PublishToOrchestrationStep>();

        // Pipeline orchestrator - Scoped to match steps
        services.AddScoped<IngestionPipeline>();

        // Background services - Only ONE consumer for the queue
        services.AddHostedService<InboundConsumer>();

        // Health checks
        services.AddHealthChecks()
            .AddCheck<RabbitMqHealthCheck>("rabbitmq")
            .AddCheck<PostgresHealthCheck>("postgres")
            .AddCheck<RedisHealthCheck>("redis");

        return services;
    }
}