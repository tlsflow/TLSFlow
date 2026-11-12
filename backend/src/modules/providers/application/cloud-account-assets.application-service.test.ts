import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../../../common/errors/app-error.js';
import type { DatabasePort } from '../../../database/database-port.js';
import { CloudAccountAssetsApplicationService } from './cloud-account-assets.application-service.js';

interface MutableCloudAccountRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  asset_kind: string;
  provider_key: string;
  display_name: string;
  account_id: string;
  credential_ref: string;
  scope: Record<string, unknown>;
  status: 'ACTIVE';
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  version: number;
}

function createDatabase(initial: MutableCloudAccountRow): { db: DatabasePort; read: () => MutableCloudAccountRow } {
  let row = structuredClone(initial);
  const db: DatabasePort = {
    exec: async () => undefined,
    transaction: async <T>(work: (tx: DatabasePort) => Promise<T>): Promise<T> => work(db),
    query: async <TRow extends Record<string, unknown>>(sql: string, params: unknown[] = []) => {
      if (sql.trimStart().startsWith('select assets.*')) {
        return { rows: [structuredClone(row)] as unknown as TRow[] };
      }
      if (sql.trimStart().startsWith('update pg_cloud_account_assets')) {
        row = {
          ...row,
          display_name: String(params[2] ?? row.display_name),
          account_id: String(params[3] ?? row.account_id),
          credential_ref: String(params[4] ?? row.credential_ref),
          scope: JSON.parse(String(params[5] ?? JSON.stringify(row.scope))),
          status: (params[7] as 'ACTIVE' | undefined) ?? row.status,
          metadata: JSON.parse(String(params[8] ?? JSON.stringify(row.metadata))),
          updated_at: String(params[9] ?? row.updated_at),
          version: Number(params[10] ?? row.version),
        };
        return { rows: [structuredClone(row)] as unknown as TRow[] };
      }
      return { rows: [] as TRow[] };
    },
  };
  return { db, read: () => structuredClone(row) };
}

function fixture(): MutableCloudAccountRow {
  const now = '2026-09-19T00:00:00.000Z';
  return {
    id: 'caa_test',
    tenant_id: 'tenant_test',
    asset_kind: 'cloud.account',
    provider_key: 'cloud.test',
    display_name: '测试云账号',
    account_id: 'account_test',
    credential_ref: 'credential://credential_test',
    scope: { endpoint: 'https://api.example.test' },
    status: 'ACTIVE',
    metadata: { gatewayId: 'gw-old', request: { method: 'POST', uri: '/' } },
    created_at: now,
    updated_at: now,
    version: 1,
  };
}

test('云账号连接预检失败时完整恢复上一个 metadata', async () => {
  const store = createDatabase(fixture());
  const service = new CloudAccountAssetsApplicationService(store.db);
  service.setGatewaysRepository({
    getGateway: async () => ({ status: 'online' } as never),
  });
  service.setConnectionTestService({
    execute: async () => {
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '候选 Gateway 不可达');
    },
  });

  await assert.rejects(
    service.switchConnection('tenant_test', 'caa_test', 'gw-new'),
    (error: unknown) => error instanceof AppError
      && error.message.includes('已恢复到上一个正常连接')
      && (error.details as { restored?: unknown } | undefined)?.restored === true,
  );
  assert.deepEqual(store.read().metadata, fixture().metadata);
  assert.equal(store.read().version, 3);
});

test('云账号连接切换成功后只更新 Gateway，保留其他 metadata', async () => {
  const store = createDatabase(fixture());
  const service = new CloudAccountAssetsApplicationService(store.db);
  service.setGatewaysRepository({ getGateway: async () => ({ status: 'online' } as never) });
  service.setConnectionTestService({ execute: async () => ({ status: 'SUCCEEDED' }) });

  const result = await service.switchConnection('tenant_test', 'caa_test', 'gw-new');
  assert.equal(result.status, 'applied');
  assert.equal(store.read().metadata.gatewayId, 'gw-new');
  assert.deepEqual(store.read().metadata.request, fixture().metadata.request);
});
