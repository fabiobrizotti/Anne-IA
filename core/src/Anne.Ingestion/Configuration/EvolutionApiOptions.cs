namespace Anne.Ingestion.Configuration;

public sealed class EvolutionApiOptions
{
    public const string SectionName = "EvolutionApi";

    public string BaseUrl { get; set; } = "http://localhost:8080";
    public string ApiKey { get; set; } = "";
    public int TimeoutSeconds { get; set; } = 10;
}