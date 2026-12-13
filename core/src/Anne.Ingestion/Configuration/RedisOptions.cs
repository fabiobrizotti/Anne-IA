namespace Anne.Ingestion.Configuration;

public sealed class RedisOptions
{
    public const string SectionName = "Redis";

    public string ConnectionString { get; set; } = "localhost:6379,abortConnect=false";
    public string InstanceName { get; set; } = "anne:";
    public int DefaultTtlSeconds { get; set; } = 3600;
}