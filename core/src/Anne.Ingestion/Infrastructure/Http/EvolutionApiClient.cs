using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using System.Net.Http.Json;
using System.Text.Json;

namespace Anne.Ingestion.Infrastructure.Http;

public sealed class EvolutionApiClient : IEvolutionApiClient, IDisposable
{
    private readonly HttpClient _httpClient;
    private readonly EvolutionApiOptions _options;
    private readonly ILogger<EvolutionApiClient> _logger;

    public EvolutionApiClient(
        HttpClient httpClient,
        IOptions<EvolutionApiOptions> options,
        ILogger<EvolutionApiClient> logger)
    {
        _httpClient = httpClient;
        _options = options.Value;
        _logger = logger;
        
        _httpClient.BaseAddress = new Uri(_options.BaseUrl);
        _httpClient.DefaultRequestHeaders.Add("apikey", _options.ApiKey);
    }

    public async Task<bool> SendTextMessageAsync(string instance, string remoteJid, string text, CancellationToken cancellationToken = default)
    {
        var payload = new
        {
            number = remoteJid,
            text = text
        };

        try
        {
            var response = await _httpClient.PostAsJsonAsync($"/message/sendText/{instance}", payload, cancellationToken);
            response.EnsureSuccessStatusCode();
            
            _logger.LogInformation("Text message sent to {RemoteJid} via instance {Instance}", remoteJid, instance);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to send text message to {RemoteJid} via instance {Instance}", remoteJid, instance);
            return false;
        }
    }

    public async Task<bool> SendMediaMessageAsync(string instance, string remoteJid, string mediaUrl, string caption, string mediaType, CancellationToken cancellationToken = default)
    {
        var payload = new
        {
            number = remoteJid,
            mediatype = mediaType,
            media = mediaUrl,
            caption = caption
        };

        try
        {
            var response = await _httpClient.PostAsJsonAsync($"/message/sendMedia/{instance}", payload, cancellationToken);
            response.EnsureSuccessStatusCode();
            
            _logger.LogInformation("Media message sent to {RemoteJid} via instance {Instance}", remoteJid, instance);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to send media message to {RemoteJid} via instance {Instance}", remoteJid, instance);
            return false;
        }
    }

    public void Dispose()
    {
        _httpClient?.Dispose();
    }
}