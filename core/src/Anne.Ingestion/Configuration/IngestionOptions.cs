namespace Anne.Ingestion.Configuration;

public sealed class IngestionOptions
{
    public const string SectionName = "Ingestion";

    public int RateLimitPerMinute { get; set; } = 60;
    public string[] HumanInterventionBlockList { get; set; } = Array.Empty<string>();
    public int MaxRetries { get; set; } = 3;
    public int RetryDelaySeconds { get; set; } = 5;
}