using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using Xunit;

namespace Anne.Ingestion.Tests.Domain;

public class HumanInterventionBlockTests
{
    private readonly HumanInterventionBlockStep _step;
    private readonly Mock<IBlockStore> _blockStoreMock;
    private readonly ILogger<HumanInterventionBlockStep> _loggerMock;
    private readonly IngestionOptions _options;

    public HumanInterventionBlockTests()
    {
        _blockStoreMock = new Mock<IBlockStore>();
        _loggerMock = new TestLogger<HumanInterventionBlockStep>();
        _options = new IngestionOptions 
        { 
            HumanInterventionBlockList = new[] { "5511888888888@s.whatsapp.net" }
        };
        _step = new HumanInterventionBlockStep(_blockStoreMock.Object, Options.Create(_options), _loggerMock);
    }

    [Fact]
    public async Task ExecuteAsync_WhenInConfiguredBlockList_ReturnsFailure()
    {
        // Arrange
        var context = CreatePipelineContext("5511888888888@s.whatsapp.net");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeFalse();
        result.ShouldContinue.Should().BeFalse();
        result.Reason.Should().Contain("blocked");
    }

    [Fact]
    public async Task ExecuteAsync_WhenInRedisBlockList_ReturnsFailure()
    {
        // Arrange
        _blockStoreMock.Setup(x => x.IsBlockedAsync("5511777777777@s.whatsapp.net", It.IsAny<CancellationToken>()))
            .ReturnsAsync(true);

        var context = CreatePipelineContext("5511777777777@s.whatsapp.net");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeFalse();
        result.ShouldContinue.Should().BeFalse();
        result.Reason.Should().Contain("blocked");
    }

    [Fact]
    public async Task ExecuteAsync_WhenNotBlocked_ReturnsSuccess()
    {
        // Arrange
        _blockStoreMock.Setup(x => x.IsBlockedAsync("5511666666666@s.whatsapp.net", It.IsAny<CancellationToken>()))
            .ReturnsAsync(false);

        var context = CreatePipelineContext("5511666666666@s.whatsapp.net");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
    }

    [Fact]
    public async Task ExecuteAsync_WithEmptyRemoteJid_SkipsBlockCheck()
    {
        // Arrange
        var context = CreatePipelineContext("");

        // Act
        var result = await _step.ExecuteAsync(context, CancellationToken.None);

        // Assert
        result.Success.Should().BeTrue();
        result.ShouldContinue.Should().BeTrue();
        _blockStoreMock.Verify(x => x.IsBlockedAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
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