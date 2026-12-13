using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using RabbitMQ.Client;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Anne.Ingestion.Infrastructure.Messaging;

public sealed class OutboundPublisher : IOutboundPublisher, IAsyncDisposable
{
    private readonly RabbitMqOptions _options;
    private readonly RabbitMqConnectionManager _connectionManager;
    private readonly ILogger<OutboundPublisher> _logger;
    private IChannel? _channel;
    private readonly SemaphoreSlim _publishLock = new(1, 1);
    private bool _initialized;

    public OutboundPublisher(
        IOptions<RabbitMqOptions> options,
        RabbitMqConnectionManager connectionManager,
        ILogger<OutboundPublisher> logger)
    {
        _options = options.Value;
        _connectionManager = connectionManager;
        _logger = logger;
    }

    public async Task InitializeAsync(CancellationToken cancellationToken = default)
    {
        if (_initialized) return;

        await _publishLock.WaitAsync(cancellationToken);
        try
        {
            if (_initialized) return;

            var connection = await _connectionManager.GetConnectionAsync(cancellationToken);
            _channel = await connection.CreateChannelAsync(cancellationToken: cancellationToken);

            // Declare exchange
            await _channel.ExchangeDeclareAsync(
                exchange: _options.OutboundExchange,
                type: ExchangeType.Direct,
                durable: true,
                autoDelete: false,
                cancellationToken: cancellationToken);

            _initialized = true;
            _logger.LogInformation("Outbound publisher initialized with exchange {Exchange}", _options.OutboundExchange);
        }
        finally
        {
            _publishLock.Release();
        }
    }

    public async Task PublishAsync(string routingKey, object message, CancellationToken cancellationToken = default)
    {
        if (!_initialized)
        {
            await InitializeAsync(cancellationToken);
        }

        if (_channel is null)
        {
            throw new InvalidOperationException("Channel not initialized");
        }

        var json = JsonSerializer.Serialize(message, new JsonSerializerOptions
        {
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
        });
        var body = Encoding.UTF8.GetBytes(json);

        var properties = new BasicProperties
        {
            Persistent = true,
            ContentType = "application/json",
            DeliveryMode = DeliveryModes.Persistent,
            MessageId = Guid.NewGuid().ToString("N"),
            Timestamp = new AmqpTimestamp(DateTimeOffset.UtcNow.ToUnixTimeSeconds())
        };

        await _channel.BasicPublishAsync(
            exchange: _options.OutboundExchange,
            routingKey: routingKey,
            mandatory: true,
            basicProperties: properties,
            body: body,
            cancellationToken: cancellationToken);

        _logger.LogDebug("Published message to {Exchange}/{RoutingKey}: {Json}", 
            _options.OutboundExchange, routingKey, json);
    }

    public async ValueTask DisposeAsync()
    {
        if (_channel is not null)
        {
            try
            {
                await _channel.CloseAsync();
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error closing publisher channel");
            }
            _channel = null;
        }
        _initialized = false;
        _publishLock.Dispose();
    }
}