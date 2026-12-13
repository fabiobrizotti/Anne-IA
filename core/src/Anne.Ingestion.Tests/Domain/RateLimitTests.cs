using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Infrastructure.Cache;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using Xunit;

namespace Anne.Ingestion.Tests.Domain;

public class RateLimitTests
{
    private readonly RateLimitStep _step;
    private readonly Mock<IRateLimiter> _rateLimiterMock;
    private readonly ILogger<RateLimitStep> _loggerMock;
    private readonly IngestionOptions _options;

    public RateLimitTests()
    {
        _rateLimiterMock = new Mock<IRateLimiter>();
        _loggerMock = new TestLogger<RateLimitStep>();
        _options = new IngestionOptions { RateLimitPerMinute = 60 };
        _step = new RateLimitStep(_rateLimiterMock.Object, Options.Create(_options), _loggerMock);
    }

    [Fact]
    public async Task ExecuteAsync_WhenRateLimitNotExceeded_ReturnsSuccess()
    {
        // Arrange
        _rateLimiterMock.Setup(x => x.TryAcquireAsync("5511999999999@s.whatsapp.net", 60, TimeSpan.FromMinutes(1), It.IsAny<CancellationToken>()))
            .ReturnsAsync(true);

        var context = CreatePipelineContext("5511999999999@s.whatsapp.net");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
    }

    [Fact]
    public async Task ExecuteAsync_WhenRateLimitExceeded_ReturnsFailure()
    {
        // Arrange
        _rateLimiterMock.Setup(x => x.TryAcquireAsync("5511999999999@s.whatsapp.net", 60, TimeSpan.FromMinutes(1), It.IsAny<CancellationToken>()))
            .ReturnsAsync(false);

        var context = CreatePipelineContext("5511999999999@s.whatsapp.net");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeFalse();
        result.ShouldContinue.Should().BeFalse();
        result.Reason.Should().Contain("Rate limit exceeded");
    }

    [Fact]
    public async Task ExecuteAsync_WithEmptyRemoteJid_SkipsRateLimit()
    {
        // Arrange
        var context = CreatePipelineContext("");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
        _rateLimiterMock.Verify(x => x.TryAcquireAsync(It.IsAny<string>(), It.IsAny<int>(), It.IsAny<TimeSpan>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    private static PipelineContext CreatePipelineContext(string remoteJid)
    {
        var inboundMessage = new InboundMessage
        {
            Instance = "instance-123",
            Type = "conversation",
            Data = new MessageKey
            {
                Id = new MessageIdentity { Id = remoteJid },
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

    private sealed class TestLogger<T> : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) { }
    }
}