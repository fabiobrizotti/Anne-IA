namespace Anne.Ingestion.Domain.Interfaces;

public interface IEvolutionApiClient : IDisposable
{
    Task<bool> SendTextMessageAsync(string instance, string remoteJid, string text, CancellationToken cancellationToken = default);
    Task<bool> SendMediaMessageAsync(string instance, string remoteJid, string mediaUrl, string caption, string mediaType, CancellationToken cancellationToken = default);
}