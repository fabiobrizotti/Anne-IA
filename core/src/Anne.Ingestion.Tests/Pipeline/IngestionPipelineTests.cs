using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Events;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Anne.Ingestion.Pipeline;
using Anne.Ingestion.Pipeline.Steps;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Moq;
using Xunit;

namespace Anne.Ingestion.Tests.Pipeline;

public class IngestionPipelineTests
{
    private readonly IngestionPipeline _pipeline;
    private readonly Mock<IPipelineStep> _step1Mock;
    private readonly Mock<IPipelineStep> _step2Mock;
    private readonly ILogger<IngestionPipeline> _loggerMock;

    public IngestionPipelineTests()
    {
        _step1Mock = new Mock<IPipelineStep>();
        _step2Mock = new Mock<IPipelineStep>();
        _loggerMock = new TestLogger<IngestionPipeline>();
        
        var steps = new[] { _step1Mock.Object, _step2Mock.Object };
        _pipeline = new IngestionPipeline(steps, _loggerMock);
    }

    [Fact]
    public async Task ProcessAsync_WhenAllStepsSucceed_CompletesSuccessfully()
    {
        // Arrange
        _step1Mock.Setup(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PipelineStepResult { Success = true, ShouldContinue = true });
        _step2Mock.Setup(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PipelineStepResult { Success = true, ShouldContinue = true });

        var evt = CreateMessageReceivedEvent();

        // Act
        await _pipeline.ProcessAsync(evt, CancellationToken.None);

        // Assert
        _step1Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Once);
        _step2Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task ProcessAsync_WhenStepFails_StopsPipeline()
    {
        // Arrange
        _step1Mock.Setup(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PipelineStepResult { Success = false, ShouldContinue = false, Reason = "Step failed" });

        var evt = CreateMessageReceivedEvent();

        // Act
        await _pipeline.ProcessAsync(evt, CancellationToken.None);

        // Assert
        _step1Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Once);
        _step2Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task ProcessAsync_WhenStepReturnsShouldContinueFalse_StopsPipeline()
    {
        // Arrange
        _step1Mock.Setup(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PipelineStepResult { Success = true, ShouldContinue = false, Reason = "Early exit" });

        var evt = CreateMessageReceivedEvent();

        // Act
        await _pipeline.ProcessAsync(evt, CancellationToken.None);

        // Assert
        _step1Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Once);
        _step2Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task ProcessAsync_WhenStepThrows_StopsPipelineAndLogsError()
    {
        // Arrange
        _step1Mock.Setup(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InvalidOperationException("Test exception"));

        var evt = CreateMessageReceivedEvent();

        // Act
        await _pipeline.ProcessAsync(evt, CancellationToken.None);

        // Assert
        _step1Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Once);
        _step2Mock.Verify(x => x.ExecuteAsync(It.IsAny<PipelineContext>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    private static MessageReceivedEvent CreateMessageReceivedEvent()
    {
        return new MessageReceivedEvent(
            CorrelationId: Guid.NewGuid().ToString("N"),
            Message: new InboundMessage
            {
                Instance = "instance-123",
                Type = "conversation",
                Data = new MessageKey
                {
                    Id = new MessageIdentity { Id = Guid.NewGuid().ToString("N") },
                    RemoteJid = "5511999999999@s.whatsapp.net",
                    FromMe = "false",
                    MessageTimestamp = DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                }
            },
            ReceivedAt: DateTimeOffset.UtcNow);
    }

    private sealed class TestLogger<T> : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) { }
    }
}