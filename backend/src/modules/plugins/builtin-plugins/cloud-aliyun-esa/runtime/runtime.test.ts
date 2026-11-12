import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { pluginId: string; version: string };
const pluginVersionId = `${manifest.pluginId}:${manifest.version}`;
const hashes = {
  packageHash: `sha256:${'1'.repeat(64)}`,
  manifestHash: `sha256:${'2'.repeat(64)}`,
  resourceHash: `sha256:${'3'.repeat(64)}`,
};

test('ESA Runner 描述符暴露发现和证书部署能力', () => {
  const previous = snapshotEnv();
  try {
    Object.assign(process.env, {
      GCAC_PLUGIN_VERSION_ID: pluginVersionId,
      GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash,
      GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash,
      GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash,
    });
    const executor = createPluginRunnerExecutor();
    assert.equal(executor.descriptor.pluginId, manifest.pluginId);
    assert.equal(executor.descriptor.pluginVersion, manifest.version);
    assert.deepEqual(executor.descriptor.capabilities, ['cloud.service.connection-test', 'cloud.service.discover', 'cloud.service.execute', 'certificate.deploy']);
    assert.deepEqual((executor.descriptor.actions as Array<{ capability: string }>).map((item) => item.capability), ['cloud.service.connection-test', 'cloud.service.discover', 'cloud.service.execute']);
  } finally {
    restoreEnv(previous);
  }
});

test('ESA 发现结果保留标准云资源和框架元数据', () => {
  const resources = normalizeDiscoveryResponse({
    resources: [{ id: 'esa-site-1', type: 'esa.site', region: 'cn-hangzhou', displayName: 'example.com', frameworkKey: 'aliyun.esa', frameworkDisplayName: '阿里云 ESA', metadata: { status: 'online' } }],
  }, { pluginId: manifest.pluginId, pluginVersionId });
  assert.deepEqual(resources[0], {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: 'cloud.aliyun.esa:esa.site:esa-site-1',
    pluginId: manifest.pluginId,
    pluginVersionId,
    provider: 'cloud.aliyun.esa',
    resourceId: 'esa-site-1',
    resourceType: 'esa.site',
    region: 'cn-hangzhou',
    displayName: 'example.com',
    frameworkKey: 'aliyun.esa',
    frameworkDisplayName: '阿里云 ESA',
    metadata: { status: 'online' },
  });
});

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'].map((key) => [key, process.env[key]]));
}

function restoreEnv(previous: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
