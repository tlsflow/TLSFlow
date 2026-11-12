import { AppError } from '../../common/errors/app-error.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DatabasePort } from '../../database/database-port.js';
import type { SystemUpdateSettings, UpdateChannel } from './system-update.types.js';

interface SettingsRow extends Record<string, unknown> {
  id: string;
  channel: UpdateChannel;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SystemUpdateSettingsRepository {
  get(): Promise<SystemUpdateSettings>;
  update(channel: UpdateChannel, version: number, updatedBy: string): Promise<SystemUpdateSettings>;
}

export class PgSystemUpdateSettingsRepository implements SystemUpdateSettingsRepository {
  constructor(
    private readonly db: DatabasePort,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {}

  async get(): Promise<SystemUpdateSettings> {
    const result = await this.db.query<SettingsRow>(
      `select id, channel, version, updated_by, created_at, updated_at
         from system_update_settings
        where id = 'singleton'`,
    );
    const row = result.rows[0];
    if (!row) {
      const configuredChannel = await readConfiguredChannel(this.environment);
      await this.db.query(
        `insert into system_update_settings (id, channel, version, updated_by)
         values ('singleton', $1, 1, $2)
         on conflict (id) do nothing`,
        [configuredChannel ?? 'stable', configuredChannel ? 'system:environment' : null],
      );
      return this.get();
    }
    const sharedFileChannel = await readSharedFileChannel(this.environment);
    if (sharedFileChannel && row.channel !== sharedFileChannel) {
      const synchronized = await this.db.query<SettingsRow>(
        `update system_update_settings
            set channel = $1, version = version + 1, updated_by = 'system:shared-file', updated_at = now()
          where id = 'singleton' and version = $2
        returning id, channel, version, updated_by, created_at, updated_at`,
        [sharedFileChannel, row.version],
      );
      if (synchronized.rows[0]) return toSettings(synchronized.rows[0]);
      return this.get();
    }
    if (row.version === 1 && row.updated_by === null) {
      const configuredChannel = parseChannel(this.environment.GCAC_RELEASE_CHANNEL);
      if (configuredChannel && row.channel !== configuredChannel) {
        const synchronized = await this.db.query<SettingsRow>(
          `update system_update_settings
              set channel = $1, version = version + 1, updated_by = 'system:environment', updated_at = now()
            where id = 'singleton' and version = $2 and updated_by is null
          returning id, channel, version, updated_by, created_at, updated_at`,
          [configuredChannel, row.version],
        );
        if (synchronized.rows[0]) return toSettings(synchronized.rows[0]);
        return this.get();
      }
    }
    return toSettings(row);
  }

  async update(channel: UpdateChannel, version: number, updatedBy: string): Promise<SystemUpdateSettings> {
    const current = await this.get();
    await persistSharedFileChannel(this.environment, channel);
    try {
      const result = await this.db.query<SettingsRow>(
        `update system_update_settings
            set channel = $1, version = version + 1, updated_by = $2, updated_at = now()
          where id = 'singleton' and version = $3
        returning id, channel, version, updated_by, created_at, updated_at`,
        [channel, updatedBy, version],
      );
      if (!result.rows[0]) {
        await persistSharedFileChannel(this.environment, current.channel);
        throw new AppError('RESOURCE_VERSION_CONFLICT', '版本更新通道已被其他请求修改，请刷新后重试');
      }
      return toSettings(result.rows[0]);
    } catch (error) {
      await persistSharedFileChannel(this.environment, current.channel).catch(() => undefined);
      throw error;
    }
  }
}

function toSettings(row: SettingsRow): SystemUpdateSettings {
  return {
    id: 'singleton',
    channel: row.channel,
    version: Number(row.version),
    ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readConfiguredChannel(environment: NodeJS.ProcessEnv): Promise<UpdateChannel | undefined> {
  return (await readSharedFileChannel(environment)) ?? parseChannel(environment.GCAC_RELEASE_CHANNEL);
}

async function readSharedFileChannel(environment: NodeJS.ProcessEnv): Promise<UpdateChannel | undefined> {
  const file = environment.GCAC_RELEASE_CHANNEL_FILE?.trim();
  if (!file) return undefined;
  try {
    return parseChannel(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function persistSharedFileChannel(environment: NodeJS.ProcessEnv, channel: UpdateChannel): Promise<void> {
  const file = environment.GCAC_RELEASE_CHANNEL_FILE?.trim();
  if (!file) return;
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.tmp.${process.pid}`;
  await writeFile(temporary, `${channel}\n`, { encoding: 'utf8', mode: 0o644 });
  await rename(temporary, file);
}

function parseChannel(value: string | undefined): UpdateChannel | undefined {
  const normalized = value?.trim();
  return normalized === 'stable' || normalized === 'dev' ? normalized : undefined;
}
