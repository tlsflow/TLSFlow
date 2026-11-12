import assert from 'node:assert/strict';
import test from 'node:test';
import { BuiltinPluginRegistry } from './builtin-plugin-registry.js';

const independentCloudPlugins = [
  'cloud.tencent.cos',
  'cloud.tencent.waf',
  'cloud.tencent.edgeone',
];

test('腾讯 COS、WAF、EdgeOne 作为独立 Canonical Plugin ID 注册并保留证书能力', async () => {
  const entries = await new BuiltinPluginRegistry().refresh();
  for (const pluginId of independentCloudPlugins) {
    const entry = entries.find((item) => item.pluginId === pluginId);
    assert.ok(entry, `${pluginId} 必须通过 Canonical Registry 注册`);
    assert.equal(entry.executionMode, 'DSL_STEP_ACTION');
    assert.ok(entry.capabilities.some((item) => item.key === 'certificate.deploy'), `${pluginId} 必须声明证书部署能力`);
    assert.ok(entry.workflows.some((item) => item.capabilityKey === 'certificate.deploy'), `${pluginId} 必须绑定证书部署 Workflow`);
  }
});
