using System.Text.Json;
using System.Text.Json.Serialization;

namespace Anne.Ingestion.Domain.Models;

/// <summary>
/// Evolution API webhook payload for messages.upsert event.
/// See: https://doc.evolution-api.com/v2/en/getting-started/webhook
/// </summary>
public sealed class EvolutionApiPayload
{
    [JsonPropertyName("event")]
    public string Event { get; set; } = string.Empty;

    [JsonPropertyName("instance")]
    public string Instance { get; set; } = string.Empty;

    [JsonPropertyName("date_time")]
    public DateTimeOffset DateTime { get; set; }

    [JsonPropertyName("data")]
    public EvolutionApiMessageData? Data { get; set; }
}

public sealed class EvolutionApiMessageData
{
    [JsonPropertyName("key")]
    public EvolutionApiMessageKey? Key { get; set; }

    [JsonPropertyName("pushName")]
    public string? PushName { get; set; }

    [JsonPropertyName("messageType")]
    public string? MessageType { get; set; }

    [JsonPropertyName("message")]
    public JsonElement Message { get; set; }

    [JsonPropertyName("messageTimestamp")]
    public long MessageTimestamp { get; set; }
}

public sealed class EvolutionApiMessageKey
{
    [JsonPropertyName("remoteJid")]
    public string RemoteJid { get; set; } = string.Empty;

    [JsonPropertyName("remoteJidAlt")]
    public string? RemoteJidAlt { get; set; }

    [JsonPropertyName("fromMe")]
    public bool FromMe { get; set; }

    [JsonPropertyName("id")]
    public string Id { get; set; } = string.Empty;
}

/// <summary>
/// Internal normalized message format used throughout the pipeline.
/// </summary>
public sealed class InboundMessage
{
    public string Instance { get; set; } = string.Empty;
    public MessageKey Data { get; set; } = new();
    public string Type { get; set; } = string.Empty;
    public JsonElement RawMessage { get; set; }
    public string? PushName { get; set; }
}

public sealed class MessageKey
{
    public MessageIdentity Id { get; set; } = new();
    public string RemoteJid { get; set; } = string.Empty;
    public string FromMe { get; set; } = "false";
    public long MessageTimestamp { get; set; }
}

public sealed class MessageIdentity
{
    public string Id { get; set; } = string.Empty;
}

public sealed class NormalizedContext
{
    public string Instance { get; set; } = string.Empty;
    public string RemoteJid { get; set; } = string.Empty;
    public string FromMe { get; set; } = string.Empty;
    public long MessageTimestamp { get; set; }
    public string MessageType { get; set; } = string.Empty;
    public string Text { get; set; } = string.Empty;
    public JsonElement RawMessage { get; set; }
    public Dictionary<string, object> Metadata { get; set; } = new();
}

public sealed class Cliente
{
    public string Id { get; set; } = string.Empty;
    public string Instance { get; set; } = string.Empty;
    public string Nome { get; set; } = string.Empty;
    public string Telefone { get; set; } = string.Empty;
    public bool Ativo { get; set; } = true;
    public bool Bloqueado { get; set; } = false;
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
}

public enum MessageType
{
    Unknown = 0,
    Text = 1,
    Image = 2,
    Audio = 3,
    Video = 4,
    Document = 5,
    Location = 6,
    Contact = 7,
    Reaction = 8,
    Sticker = 9
}