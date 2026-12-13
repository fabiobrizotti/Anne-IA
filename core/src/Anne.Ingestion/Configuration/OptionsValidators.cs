using Anne.Ingestion.Configuration;
using FluentValidation;
using Microsoft.Extensions.Options;

namespace Anne.Ingestion.Configuration;

public sealed class RabbitMqOptionsValidator : IValidateOptions<RabbitMqOptions>
{
    private readonly RabbitMqOptionsFluentValidator _validator = new();

    public ValidateOptionsResult Validate(string? name, RabbitMqOptions options)
    {
        var result = _validator.Validate(options);
        if (result.IsValid)
        {
            return ValidateOptionsResult.Success;
        }
        return ValidateOptionsResult.Fail(result.Errors.Select(e => e.ErrorMessage));
    }

    private sealed class RabbitMqOptionsFluentValidator : AbstractValidator<RabbitMqOptions>
    {
        public RabbitMqOptionsFluentValidator()
        {
            RuleFor(x => x.Host).NotEmpty().WithMessage("RabbitMQ host is required");
            RuleFor(x => x.Port).GreaterThan(0).WithMessage("RabbitMQ port must be greater than 0");
            RuleFor(x => x.Username).NotEmpty().WithMessage("RabbitMQ username is required");
            RuleFor(x => x.Password).NotEmpty().WithMessage("RabbitMQ password is required");
            RuleFor(x => x.PrefetchCount).GreaterThan(0).WithMessage("Prefetch count must be greater than 0");
            RuleFor(x => x.DeliveryLimit).GreaterThan(0).WithMessage("Delivery limit must be greater than 0");
            RuleFor(x => x.InboundQueue).NotEmpty().WithMessage("Inbound queue name is required");
            RuleFor(x => x.OutboundExchange).NotEmpty().WithMessage("Outbound exchange name is required");
        }
    }
}

public sealed class PostgresOptionsValidator : IValidateOptions<PostgresOptions>
{
    private readonly PostgresOptionsFluentValidator _validator = new();

    public ValidateOptionsResult Validate(string? name, PostgresOptions options)
    {
        var result = _validator.Validate(options);
        if (result.IsValid)
        {
            return ValidateOptionsResult.Success;
        }
        return ValidateOptionsResult.Fail(result.Errors.Select(e => e.ErrorMessage));
    }

    private sealed class PostgresOptionsFluentValidator : AbstractValidator<PostgresOptions>
    {
        public PostgresOptionsFluentValidator()
        {
            RuleFor(x => x.Host).NotEmpty().WithMessage("PostgreSQL host is required");
            RuleFor(x => x.Port).GreaterThan(0).WithMessage("PostgreSQL port must be greater than 0");
            RuleFor(x => x.Database).NotEmpty().WithMessage("PostgreSQL database name is required");
            RuleFor(x => x.Username).NotEmpty().WithMessage("PostgreSQL username is required");
            RuleFor(x => x.Password).NotEmpty().WithMessage("PostgreSQL password is required");
            RuleFor(x => x.MaxPoolSize).GreaterThan(0).WithMessage("Max pool size must be greater than 0");
        }
    }
}

public sealed class RedisOptionsValidator : IValidateOptions<RedisOptions>
{
    private readonly RedisOptionsFluentValidator _validator = new();

    public ValidateOptionsResult Validate(string? name, RedisOptions options)
    {
        var result = _validator.Validate(options);
        if (result.IsValid)
        {
            return ValidateOptionsResult.Success;
        }
        return ValidateOptionsResult.Fail(result.Errors.Select(e => e.ErrorMessage));
    }

    private sealed class RedisOptionsFluentValidator : AbstractValidator<RedisOptions>
    {
        public RedisOptionsFluentValidator()
        {
            RuleFor(x => x.ConnectionString).NotEmpty().WithMessage("Redis connection string is required");
            RuleFor(x => x.InstanceName).NotEmpty().WithMessage("Redis instance name is required");
            RuleFor(x => x.DefaultTtlSeconds).GreaterThan(0).WithMessage("Default TTL must be greater than 0");
        }
    }
}

public sealed class EvolutionApiOptionsValidator : IValidateOptions<EvolutionApiOptions>
{
    private readonly EvolutionApiOptionsFluentValidator _validator = new();

    public ValidateOptionsResult Validate(string? name, EvolutionApiOptions options)
    {
        var result = _validator.Validate(options);
        if (result.IsValid)
        {
            return ValidateOptionsResult.Success;
        }
        return ValidateOptionsResult.Fail(result.Errors.Select(e => e.ErrorMessage));
    }

    private sealed class EvolutionApiOptionsFluentValidator : AbstractValidator<EvolutionApiOptions>
    {
        public EvolutionApiOptionsFluentValidator()
        {
            RuleFor(x => x.BaseUrl).NotEmpty().WithMessage("Evolution API base URL is required");
            RuleFor(x => x.BaseUrl).Must(BeValidUri).WithMessage("Evolution API base URL must be a valid URI");
            RuleFor(x => x.ApiKey).NotEmpty().WithMessage("Evolution API key is required");
            RuleFor(x => x.TimeoutSeconds).GreaterThan(0).WithMessage("Timeout must be greater than 0");
        }

        private static bool BeValidUri(string uri) => Uri.TryCreate(uri, UriKind.Absolute, out _);
    }
}

public sealed class IngestionOptionsValidator : IValidateOptions<IngestionOptions>
{
    private readonly IngestionOptionsFluentValidator _validator = new();

    public ValidateOptionsResult Validate(string? name, IngestionOptions options)
    {
        var result = _validator.Validate(options);
        if (result.IsValid)
        {
            return ValidateOptionsResult.Success;
        }
        return ValidateOptionsResult.Fail(result.Errors.Select(e => e.ErrorMessage));
    }

    private sealed class IngestionOptionsFluentValidator : AbstractValidator<IngestionOptions>
    {
        public IngestionOptionsFluentValidator()
        {
            RuleFor(x => x.RateLimitPerMinute).GreaterThan(0).WithMessage("Rate limit per minute must be greater than 0");
            RuleFor(x => x.MaxRetries).GreaterThanOrEqualTo(0).WithMessage("Max retries must be non-negative");
            RuleFor(x => x.RetryDelaySeconds).GreaterThanOrEqualTo(0).WithMessage("Retry delay must be non-negative");
        }
    }
}