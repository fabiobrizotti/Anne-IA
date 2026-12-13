namespace Anne.Ingestion.Configuration;

public sealed class PostgresOptions
{
    public const string SectionName = "Postgres";

    public string Host { get; set; } = "localhost";
    public int Port { get; set; } = 5432;
    public string Database { get; set; } = "anne";
    public string Username { get; set; } = "anne";
    public string Password { get; set; } = "anne_password";
    public int MaxPoolSize { get; set; } = 20;
    public int CommandTimeout { get; set; } = 30;
    public string? ConnectionString { get; set; }

    public string GetConnectionString() =>
        !string.IsNullOrWhiteSpace(ConnectionString)
            ? ConnectionString
            : $"Host={Host};Port={Port};Database={Database};Username={Username};Password={Password};Maximum Pool Size={MaxPoolSize};Command Timeout={CommandTimeout};";
}