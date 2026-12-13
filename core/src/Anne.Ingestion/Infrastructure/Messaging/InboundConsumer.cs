using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Domain.Events;
using Anne.Ingestion.Pipeline;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;
using System.Text;
using System.Text.Json;

namespace Anne.Ingestion.Infrastructure.Messaging;

public sealed class InboundConsumer : BackgroundService
{
    private readonly RabbitMqOptions _options;
    private readonly RabbitMqConnectionManager _connectionManager;
    private readonly ILogger<InboundConsumer> _logger;
    private readonly IServiceScopeFactory _scopeFactory;
    private IChannel? _channel;
    private string? _consumerTag;

    // JSON options for Evolution API payload (case-insensitive property matching)
    private static readonly JsonSerializerOptions _jsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        AllowTrailingCommas = true
    };

    public InboundConsumer(
        IOptions<RabbitMqOptions> options,
        RabbitMqConnectionManager connectionManager,
        ILogger<InboundConsumer> logger,
        IServiceScopeFactory scopeFactory)
    {
        _options = options.Value;
        _connectionManager = connectionManager;
        _logger = logger;
        _scopeFactory = scopeFactory;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await ConsumeAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error in consumer loop, retrying in 5s...");
                await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken);
            }
        }
    }

    private async Task ConsumeAsync(CancellationToken stoppingToken)
    {
        var connection = await _connectionManager.GetConnectionAsync(stoppingToken);
        _channel = await connection.CreateChannelAsync(cancellationToken: stoppingToken);

        // Configure QoS (prefetchSize = 0 means no limit on message size)
        await _channel.BasicQosAsync(
            prefetchSize: 0,
            prefetchCount: (ushort)_options.PrefetchCount,
            global: false,
            cancellationToken: stoppingToken);

        // Declare queue (idempotent - already exists from definitions.json)
        await _channel.QueueDeclareAsync(
            queue: _options.InboundQueue,
            durable: true,
            exclusive: false,
            autoDelete: false,
            arguments: new Dictionary<string, object?>
            {
                ["x-queue-type"] = "quorum",
                ["x-delivery-limit"] = _options.DeliveryLimit,
                ["x-dead-letter-exchange"] = "anne.direct.dlx",
                ["x-dead-letter-routing-key"] = "dlq.inbound"
            },
            cancellationToken: stoppingToken);

        var consumer = new AsyncEventingBasicConsumer(_channel);
        consumer.ReceivedAsync += OnMessageReceivedAsync;

        _consumerTag = await _channel.BasicConsumeAsync(
            queue: _options.InboundQueue,
            autoAck: false,
            consumer: consumer,
            cancellationToken: stoppingToken);

        _logger.LogInformation("Started consuming from queue {Queue} with consumer tag {ConsumerTag}",
            _options.InboundQueue, _consumerTag);

        // Wait for cancellation
        try
        {
            await Task.Delay(Timeout.Infinite, stoppingToken);
        }
        catch (OperationCanceledException)
        {
            // Expected on shutdown
        }
        finally
        {
            await StopConsumingAsync();
        }
    }

    private async Task OnMessageReceivedAsync(object sender, BasicDeliverEventArgs args)
    {
        var correlationId = args.BasicProperties.CorrelationId ?? Guid.NewGuid().ToString("N");
        var deliveryTag = args.DeliveryTag;

        using var scope = _logger.BeginScope(new Dictionary<string, object>
        {
            ["correlationId"] = correlationId,
            ["deliveryTag"] = deliveryTag
        });

        try
        {
            var body = args.Body.ToArray();
            var json = Encoding.UTF8.GetString(body);

            _logger.LogDebug("Received message: {Json}", json);

            // Deserialize Evolution API payload
            EvolutionApiPayload? payload;
            try
            {
                payload = JsonSerializer.Deserialize<EvolutionApiPayload>(json, _jsonOptions);
            }
            catch (JsonException ex)
            {
                _logger.LogError(ex, "Failed to deserialize Evolution API payload, sending to DLQ");
                await NackAsync(deliveryTag, requeue: false);
                return;
            }

            if (payload is null || payload.Data is null)
            {
                _logger.LogWarning("Deserialized payload is null or missing data, sending to DLQ");
                await NackAsync(deliveryTag, requeue: false);
                return;
            }

            // Only process messages.upsert events
            if (!string.Equals(payload.Event, "messages.upsert", StringComparison.OrdinalIgnoreCase))
            {
                _logger.LogDebug("Ignoring non-upsert event: {Event}", payload.Event);
                await AckAsync(deliveryTag);
                return;
            }

            // Convert Evolution API payload to internal InboundMessage format
            var message = ConvertToInboundMessage(payload);

            if (message is null)
            {
                _logger.LogWarning("Failed to convert payload to InboundMessage, sending to DLQ");
                await NackAsync(deliveryTag, requeue: false);
                return;
            }

            // Create event and process using a new DI scope per message
            var evt = new MessageReceivedEvent(correlationId, message, DateTimeOffset.UtcNow);
            
            using var serviceScope = _scopeFactory.CreateAsyncScope();
            var pipeline = serviceScope.ServiceProvider.GetRequiredService<IngestionPipeline>();
            await pipeline.ProcessAsync(evt, CancellationToken.None);

            // ACK on success
            await AckAsync(deliveryTag);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error processing message");
            // NACK without requeue to send to DLQ
            await NackAsync(deliveryTag, requeue: false);
        }
    }

    private InboundMessage? ConvertToInboundMessage(EvolutionApiPayload payload)
    {
        try
        {
            var data = payload.Data!;
            var key = data.Key;
            
            if (key is null)
            {
                _logger.LogWarning("Message key is null");
                return null;
            }

            // Convert messageTimestamp from Unix seconds to milliseconds if needed
            var timestamp = data.MessageTimestamp;
            if (timestamp < 1_000_000_000_000) // Unix seconds
            {
                timestamp *= 1000;
            }

            return new InboundMessage
            {
                Instance = payload.Instance,
                Type = data.MessageType ?? string.Empty,
                RawMessage = data.Message, // Store the original message content for text extraction
                PushName = data.PushName, // Capture pushName from Evolution API payload
                Data = new MessageKey
                {
                    Id = new MessageIdentity { Id = key.Id ?? Guid.NewGuid().ToString("N") },
                    RemoteJid = key.RemoteJid ?? string.Empty,
                    FromMe = key.FromMe ? "true" : "false",
                    MessageTimestamp = timestamp
                }
            };
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error converting Evolution API payload to InboundMessage");
            return null;
        }
    }

    private async Task AckAsync(ulong deliveryTag)
    {
        if (_channel is not null)
        {
            try
            {
                await _channel.BasicAckAsync(deliveryTag, multiple: false);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to ACK message {DeliveryTag}", deliveryTag);
            }
        }
    }

    private async Task NackAsync(ulong deliveryTag, bool requeue)
    {
        if (_channel is not null)
        {
            try
            {
                await _channel.BasicNackAsync(deliveryTag, multiple: false, requeue: requeue);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to NACK message {DeliveryTag}", deliveryTag);
            }
        }
    }

    private async Task StopConsumingAsync()
    {
        if (_channel is not null && _consumerTag is not null)
        {
            try
            {
                await _channel.BasicCancelAsync(_consumerTag);
                _logger.LogInformation("Stopped consuming from queue {Queue}", _options.InboundQueue);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error stopping consumer");
            }
        }
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await StopConsumingAsync();
        await base.StopAsync(cancellationToken);
    }
}