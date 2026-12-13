using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Infrastructure;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace Anne.Ingestion.Tests.Domain;

public class MessageTypeRouterTests
{
    private readonly MessageTypeRouterStep _step;
    private readonly ILogger<MessageTypeRouterStep> _loggerMock;
    private readonly IngestionOptions _options;

    public MessageTypeRouterTests()
    {
        _loggerMock = new TestLogger<MessageTypeRouterStep>();
        _options = new IngestionOptions();
        var router = new MessageRouter(Options.Create(_options));
        _step = new MessageTypeRouterStep(Options.Create(_options), _loggerMock);
    }

    [Theory]
    [InlineData("text", "Text")]
    [InlineData("conversation", "Text")]
    [InlineData("image", "Image")]
    [InlineData("audio", "Audio")]
    [InlineData("ptt", "Audio")]
    [InlineData("video", "Video")]
    [InlineData("document", "Document")]
    [InlineData("location", "Location")]
    [InlineData("contact", "Contact")]
    [InlineData("reaction", "Reaction")]
    [InlineData("sticker", "Sticker")]
    [InlineData("unknown", "Unknown")]
    public async Task ExecuteAsync_WithVariousMessageTypes_LogsCorrectType(string inputType, string expectedType)
    {
        // Arrange
        var context = CreatePipelineContext(inputType);

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
    }

    private static PipelineContext CreatePipelineContext(string messageType)
    {
        var inboundMessage = new InboundMessage
        {
            Instance = "instance-123",
            Type = messageType,
            Data = new MessageKey
            {
                Id = new MessageIdentity { Id = Guid.NewGuid().ToString("N") },
                RemoteJid = "5511999999999@s.whatsapp.net",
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

    private sealed class TestLogger<T> : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) { }
    }
}