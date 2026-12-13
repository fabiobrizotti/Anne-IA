using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using System.Text.Json;
using Xunit;

namespace Anne.Ingestion.Tests.Domain;

public class NormalizeContextTests
{
    private readonly NormalizeContextStep _step;
    private readonly ILogger<NormalizeContextStep> _loggerMock;

    public NormalizeContextTests()
    {
        _loggerMock = new TestLogger<NormalizeContextStep>();
        _step = new NormalizeContextStep(new TestMessageRouter(), _loggerMock);
    }

    [Fact]
    public async Task ExecuteAsync_WithConversationMessage_ExtractsTextAndRemoteJid()
    {
        // Arrange
        var context = CreatePipelineContext(
            messageType: "conversation",
            messageJson: JsonDocument.Parse("""{"conversation": "Olá Anne"}""").RootElement,
            remoteJid: "5511999999999@s.whatsapp.net",
            remoteJidAlt: null);

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
        context.NormalizedContext.Should().NotBeNull();
        context.NormalizedContext!.MessageType.Should().Be("Text");
        context.NormalizedContext.Text.Should().Be("Olá Anne");
        context.NormalizedContext.RemoteJid.Should().Be("5511999999999@s.whatsapp.net");
    }

    [Fact]
    public async Task ExecuteAsync_WithImageMessage_ExtractsCaption()
    {
        // Arrange
        var context = CreatePipelineContext(
            messageType: "image",
            messageJson: JsonDocument.Parse("""{"imageMessage": {"caption": "Foto legal", "url": "http://example.com/img.jpg"}}""").RootElement,
            remoteJid: "5511999999999@s.whatsapp.net",
            remoteJidAlt: null);

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        context.NormalizedContext!.MessageType.Should().Be("Image");
        context.NormalizedContext.Text.Should().Be("Foto legal");
    }

    [Fact]
    public async Task ExecuteAsync_WithUnknownType_ReturnsUnknown()
    {
        // Arrange
        var context = CreatePipelineContext(
            messageType: "unknown_type",
            messageJson: JsonDocument.Parse("""{}""").RootElement,
            remoteJid: "5511999999999@s.whatsapp.net",
            remoteJidAlt: null);

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        context.NormalizedContext!.MessageType.Should().Be("Unknown");
    }

    private static PipelineContext CreatePipelineContext(
        string messageType,
        JsonElement messageJson,
        string remoteJid,
        string? remoteJidAlt)
    {
        var inboundMessage = new InboundMessage
        {
            Instance = "instance-123",
            Type = messageType,
            RawMessage = messageJson,
            Data = new MessageKey
            {
                Id = new MessageIdentity { Id = Guid.NewGuid().ToString("N") },
                RemoteJid = remoteJid,
                FromMe = "false",
                MessageTimestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
            }
        };

        return new PipelineContext
        {
            Message = inboundMessage,
            CorrelationId = Guid.NewGuid().ToString("N")
        };
    }

    private sealed class TestMessageRouter : IMessageRouter
    {
        public MessageType Route(InboundMessage message)
        {
            var messageType = message.Type?.ToLowerInvariant() ?? string.Empty;
            return messageType switch
            {
                "text" or "conversation" => MessageType.Text,
                "image" => MessageType.Image,
                "audio" or "ptt" => MessageType.Audio,
                "video" => MessageType.Video,
                "document" => MessageType.Document,
                "location" => MessageType.Location,
                "contact" => MessageType.Contact,
                "reaction" => MessageType.Reaction,
                "sticker" => MessageType.Sticker,
                _ => MessageType.Unknown
            };
        }
    }

    private sealed class TestLogger<T> : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) { }
    }
}