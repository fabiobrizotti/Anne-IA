namespace Anne.Ingestion.Configuration;

public sealed class RabbitMqOptions
{
    public const string SectionName = "RabbitMq";

    public string Host { get; set; } = "localhost";
    public int Port { get; set; } = 5672;
    public string Username { get; set; } = "guest";
    public string Password { get; set; } = "guest";
    public string VirtualHost { get; set; } = "/";
    public int PrefetchCount { get; set; } = 10;
    public int DeliveryLimit { get; set; } = 3;
    public string InboundQueue { get; set; } = "anne.inbound.raw.q";
    public string OutboundExchange { get; set; } = "anne.direct.outbound";
    public string OutboundRoutingKey { get; set; } = "outbound";
}