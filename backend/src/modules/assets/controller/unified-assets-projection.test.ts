import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAuthorizationFilter } from '../../../common/pagination/pagination.js';
import { AssetsController, compareUnifiedAssets, getAssetsRouteContracts, isObjectAllowed, matchesUnifiedAssetFilter, normalizeReadAuthorization, projectCloudAccountAsset, projectDeviceAsset, projectServiceAsset } from './assets.controller.js';

test('统一资产投影为设备和云服务提供稳定 assetRef 与通用动作', () => {
  const device = projectDeviceAsset({
    id: 'device-1', displayName: '服务器', category: 'SERVER', productFamily: 'agent_host', managementMethod: 'AGENT',
    health: 'HEALTHY', sourceStatus: 'ACTIVE', applicationAssetCount: 0, capabilities: [], extensionType: 'AGENT',
  }, true);
  const cloud = projectServiceAsset({ id: 'cloud-1', displayName: 'CDN', address: 'cdn.example.com', status: 'ACTIVE' }, true);
  assert.deepEqual(device.assetRef, { rootType: 'DEVICE', id: 'device-1' });
  assert.deepEqual(cloud.assetRef, { rootType: 'SERVICE_ASSET', id: 'cloud-1' });
  assert.deepEqual(device.availableActions, ['VIEW', 'EDIT', 'DELETE']);
  assert.deepEqual(cloud.availableActions, ['VIEW', 'EDIT', 'DELETE']);
});

test('云账号投影进入统一资产中心并保留 Gateway 连接引用', () => {
  const cloudAccount = projectCloudAccountAsset({
    id: 'account-1',
    tenantId: 'tenant-1',
    assetKind: 'cloud.account',
    providerKey: 'cloud.test',
    displayName: '测试云账号',
    credentialRef: 'credential://account-1',
    scope: { endpoint: 'https://[2001:db8::1]:8443/api' },
    status: 'ACTIVE',
    metadata: { gatewayId: 'gateway-1' },
    createdAt: '2026-09-19T00:00:00.000Z',
    updatedAt: '2026-09-19T00:00:00.000Z',
    version: 1,
  }, true);
  assert.deepEqual(cloudAccount.assetRef, { rootType: 'CLOUD_ACCOUNT', id: 'account-1' });
  assert.equal(cloudAccount.gatewayId, 'gateway-1');
  assert.equal(cloudAccount.managementAddress, 'https://[2001:db8::1]:8443/api');
  assert.deepEqual(cloudAccount.availableActions, ['VIEW', 'EDIT', 'DELETE']);
});

test('统一资产筛选和排序不依赖前端拼表', () => {
  const cloud = projectServiceAsset({ id: 'cloud-1', displayName: 'CDN', address: 'cdn.example.com', status: 'ACTIVE' }, false);
  assert.equal(matchesUnifiedAssetFilter(cloud, { category: 'CLOUD', managementMethod: 'PLUGIN' }), true);
  assert.equal(matchesUnifiedAssetFilter(cloud, { category: 'SERVER' }), false);
  assert.equal(compareUnifiedAssets({ displayName: 'B' }, { displayName: 'A' }, { field: 'displayName', direction: 'asc' }) > 0, true);
});

test('统一资产列表只读取云服务 ServiceAsset，不混入应用资产', async () => {
  let observedFilter: Record<string, string> | undefined;
  const service = {
    listServiceAssets: async (_tenantId: string, query: { filter: Record<string, string> }) => {
      observedFilter = query.filter;
      const items = [
        { id: 'application-1', displayName: '应用', address: 'app.example.com', assetKind: 'APPLICATION', status: 'ACTIVE' },
        { id: 'cloud-1', displayName: '云服务', address: 'cloud.example.com', assetKind: 'CLOUD_SERVICE', status: 'ACTIVE' },
      ].filter((item) => item.assetKind === query.filter.assetKind);
      return { items, page: 1, pageSize: 5000, total: items.length };
    },
  };
  const controller = new AssetsController(undefined, service as any);
  const response = await (controller as any).listUnifiedAssets({
    method: 'GET',
    path: '/api/v1/assets',
    query: { page: '1', pageSize: '20' },
    headers: {},
    context: { tenantId: 'tenant-assets', tenantScope: undefined, actorId: 'user-assets' },
  });

  assert.equal(observedFilter?.assetKind, 'CLOUD_SERVICE');
  assert.deepEqual(response.items.map((item: { id: string }) => item.id), ['cloud-1']);
});

test('统一资产对象 deny 优先于 allow，空授权不会放行对象', () => {
  assert.equal(isObjectAllowed({ unrestricted: true, deniedObjectIds: ['device-1'] }, 'device-1'), false);
  assert.equal(isObjectAllowed({ objectIds: ['device-1'], deniedObjectIds: ['device-1'] }, 'device-1'), false);
  assert.equal(isObjectAllowed({ empty: true }, 'device-1'), false);
  assert.equal(isObjectAllowed({ unrestricted: true }, 'device-1'), true);
});

test('全局读取权限下的空对象授权不应把设备列表裁剪为空', () => {
  const normalized = normalizeReadAuthorization({ empty: true }, true);
  assert.equal(normalized?.unrestricted, true);
  assert.equal(normalized?.empty, false);
  assert.deepEqual(normalized?.objectIds, undefined);
});

test('显式对象拒绝不能被全局读取权限的归一化覆盖', () => {
  const normalized = normalizeReadAuthorization({ empty: true, deniedObjectIds: ['device-1'] }, true);
  assert.equal(normalized?.unrestricted, true);
  assert.deepEqual(normalized?.deniedObjectIds, ['device-1']);
  assert.equal(isObjectAllowed(normalized, 'device-1'), false);
  const visible = applyAuthorizationFilter([{ id: 'device-1' }, { id: 'device-2' }], {
    page: 1,
    pageSize: 20,
    filter: {},
    authorization: { ...normalized, objectIdField: 'id' },
  });
  assert.deepEqual(visible.map((item) => item.id), ['device-2']);
});

test('全局授权带 SYSTEM 所有权标签时仍允许租户内无 ownerType 的设备摘要', () => {
  const visible = applyAuthorizationFilter([{ id: 'device-1' }, { id: 'device-2' }], {
    page: 1,
    pageSize: 20,
    filter: {},
    authorization: {
      unrestricted: true,
      empty: false,
      ownerTypes: ['SYSTEM'],
      objectIds: [],
      dynamicConditions: [{}],
      deniedObjectIds: ['device-2'],
    },
  });
  assert.deepEqual(visible.map((item) => item.id), ['device-1']);
});

test('统一资产详情和动作路由属于资产合同', () => {
  const routes = getAssetsRouteContracts();
  assert.equal(routes.some((route) => route.operationId === 'getAssetDetail' && route.path === '/api/v1/assets/detail'), true);
  const action = routes.find((route) => route.operationId === 'executeAssetAction');
  assert.equal(action?.path, '/api/v1/assets/actions');
  assert.deepEqual(action?.requestSchema?.required, ['assetRef', 'action']);
});
