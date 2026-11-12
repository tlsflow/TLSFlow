import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDiscoveryResponse } from './index.js';

test('Kodo Bucket 与域名响应归一化为对象存储资源', () => {
  const result = normalizeDiscoveryResponse([
    { request: { service: 'uc', path: '/buckets', method: 'GET' }, response: { statusCode: 200, body: ['demo-bucket'] } },
    { request: { service: 'uc', path: '/v2/domains', method: 'GET', query: { tbl: 'demo-bucket' } }, response: { statusCode: 200, body: ['demo-bucket.example.com'] } },
  ], { pluginId: 'cloud.qiniu.object-storage', pluginVersionId: 'cloud.qiniu.object-storage:1.0.5' });
  assert.deepEqual(result.map((item) => item.resourceType), ['object-storage.bucket', 'object-storage.domain']);
  assert.equal(result[0]?.resourceId, 'demo-bucket');
  assert.equal(result[1]?.metadata?.bucket, 'demo-bucket');
});

test('Kodo 原始 Bucket 数组不会生成证书资源', () => {
  const result = normalizeDiscoveryResponse(['demo-bucket'], { pluginId: 'cloud.qiniu.object-storage', pluginVersionId: 'fixture' });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.resourceType, 'object-storage.bucket');
  assert.equal(result.some((item) => item.resourceType === 'ssl.certificate'), false);
});
