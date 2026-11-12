import type { DatabasePort } from '../../database/database-port.js';
import type { SystemNetworkHost, SystemNetworkSettings } from './system-network.types.js';

interface SettingsRow extends Record<string, unknown> {
  id: string; hosts: unknown; dns_servers: unknown; version: number; updated_by: string | null; created_at: string; updated_at: string;
}

export interface SystemNetworkSettingsRepository {
  get(): Promise<SystemNetworkSettings>;
  update(hosts: readonly SystemNetworkHost[], dnsServers: readonly string[], version: number, updatedBy: string): Promise<SystemNetworkSettings | undefined>;
}

export class PgSystemNetworkSettingsRepository implements SystemNetworkSettingsRepository {
  constructor(private readonly db: DatabasePort) {}

  async get(): Promise<SystemNetworkSettings> {
    const result = await this.db.query<SettingsRow>('select id, hosts, dns_servers, version, updated_by, created_at, updated_at from system_network_settings where id = \'singleton\'');
    const row = result.rows[0];
    if (!row) {
      await this.db.query(`insert into system_network_settings (id, hosts, dns_servers) values ('singleton', '[]'::jsonb, '[]'::jsonb) on conflict (id) do nothing`);
      return this.get();
    }
    return toSettings(row);
  }

  async update(hosts: readonly SystemNetworkHost[], dnsServers: readonly string[], version: number, updatedBy: string): Promise<SystemNetworkSettings | undefined> {
    const result = await this.db.query<SettingsRow>(`update system_network_settings set hosts = $1::jsonb, dns_servers = $2::jsonb, version = version + 1, updated_by = $3, updated_at = now() where id = 'singleton' and version = $4 returning id, hosts, dns_servers, version, updated_by, created_at, updated_at`, [JSON.stringify(hosts), JSON.stringify(dnsServers), updatedBy, version]);
    return result.rows[0] ? toSettings(result.rows[0]) : undefined;
  }
}

function toSettings(row: SettingsRow): SystemNetworkSettings {
  return {
    id: 'singleton',
    hosts: Array.isArray(row.hosts) ? row.hosts as SystemNetworkHost[] : [],
    dnsServers: Array.isArray(row.dns_servers) ? row.dns_servers.map(String) : [],
    version: Number(row.version),
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
