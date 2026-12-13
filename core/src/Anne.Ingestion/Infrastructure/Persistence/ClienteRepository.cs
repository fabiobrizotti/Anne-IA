using Anne.Ingestion.Configuration;
using Anne.Ingestion.Domain.Interfaces;
using Anne.Ingestion.Domain.Models;
using Dapper;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;

namespace Anne.Ingestion.Infrastructure.Persistence;

public sealed class ClienteRepository : IClienteRepository
{
    private readonly PostgresOptions _options;
    private readonly ILogger<ClienteRepository> _logger;

    public ClienteRepository(IOptions<PostgresOptions> options, ILogger<ClienteRepository> logger)
    {
        _options = options.Value;
        _logger = logger;
    }

    private NpgsqlConnection CreateConnection() => new(_options.GetConnectionString());

    public async Task<Cliente?> GetByInstanceAsync(string instance, CancellationToken cancellationToken = default)
    {
        const string sql = @"SELECT 
                                id AS Id, 
                                id AS Instance,
                                nome AS Nome,
                                telefone AS Telefone,
                                ativo AS Ativo,
                                CASE WHEN ativo = false THEN true ELSE false END AS Bloqueado,
                                criado_em AS CreatedAt,
                                atualizado_em AS UpdatedAt
                             FROM clientes 
                             WHERE id = @Instance 
                             LIMIT 1";

        await using var conn = CreateConnection();
        await conn.OpenAsync(cancellationToken);

        return await conn.QueryFirstOrDefaultAsync<Cliente>(sql, new { Instance = instance });
    }

    public async Task<Cliente?> GetByRemoteJidAsync(string remoteJid, CancellationToken cancellationToken = default)
    {
        // The clientes table doesn't have a remoteJid column.
        // The Instance (id) is matched against the remoteJid pattern.
        // For now, we return null as this lookup isn't directly supported by the schema.
        // A mapping table or extended query would be needed for phone-to-instance resolution.
        await Task.CompletedTask; // Suppress CS1998 warning
        _logger.LogWarning("GetByRemoteJidAsync not fully implemented - clientes table lacks remoteJid column");
        return null;
    }
}