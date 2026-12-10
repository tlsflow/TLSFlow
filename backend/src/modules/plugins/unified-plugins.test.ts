import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GCAC_VERSION } from '../../common/version.js';
import type { UnifiedPluginVersionRecord } from './dto/unified-plugins.dto.js';
import { compareSemanticVersions, UnifiedPluginsApplicationService } from './application/unified-plugins.application-service.js';
import { hostLocales } from './locales/plugin-locale.service.js';
import type { UnifiedPluginsRepository } from './repository/unified-plugins.repository.js';

test('用户插件版本比较遵循 SemVer 预发布优先级', () => {
  assert.ok(compareSemanticVersions('1.0.0', '1.0.0-beta.2') > 0);
  assert.ok(compareSemanticVersions('1.0.0-beta.2', '1.0.0-beta.11') < 0);
});

test('外部市场导入的插件必须满足当前 GCAC 宿主版本', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...workflowPluginInput().manifest, minGcacVersion: '999.0.0' },
    }),
    (error: any) => error.errorCode === 'VALIDATION_FAILED'
      && error.details?.pluginId === 'test.device.workflow'
      && error.details?.currentGcacVersion === GCAC_VERSION
      && error.details?.minGcacVersion === '999.0.0',
  );
});

test('统一 Manifest 拒绝无效的最低宿主版本', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...workflowPluginInput().manifest, minGcacVersion: '1.0' },
    }),
    /版本号不是有效的 SemVer/,
  );
});

test('用户插件启用前再次执行宿主版本兼容性门禁', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const imported = await service.importVersion('tenant-1', workflowPluginInput());
  records.set(imported.id, {
    ...imported,
    manifest: { ...imported.manifest, minGcacVersion: '999.0.0' },
  });

  await assert.rejects(
    () => service.enableVersion(imported.id),
    (error: any) => error.errorCode === 'VALIDATION_FAILED'
      && error.details?.currentGcacVersion === GCAC_VERSION
      && error.details?.minGcacVersion === '999.0.0',
  );
  assert.equal(records.get(imported.id)?.status, 'DISABLED');
});

test('用户插件导入后保持禁用并可直接手动启用', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const repository = memoryRepository(records);
  const service = new UnifiedPluginsApplicationService(repository);
  const input = workflowPluginInput();
  const imported = await service.importVersion('tenant-1', input);
  assert.equal(imported.status, 'DISABLED');
  assert.equal(imported.permissionApprovalStatus, 'NOT_REQUIRED');
  assert.deepEqual(imported.approvedPermissions, imported.manifest.permissions);
  const compatibility = await service.approvePermissions(imported.id, ['network.http']);
  assert.equal(compatibility.permissionApprovalStatus, 'NOT_REQUIRED');
  assert.equal(compatibility.status, 'DISABLED');
  assert.equal((await service.enableVersion(imported.id)).status, 'ENABLED');
  assert.equal((await service.disableVersion(imported.id)).status, 'DISABLED');
  const same = await service.importVersion('tenant-1', input);
  assert.equal(same.id, imported.id);
  await assert.rejects(
    () => service.importVersion('tenant-1', { ...input, packageContent: 'changed' }),
    /不可覆盖/,
  );
});

test('同一插件发布新版本会退休旧当前版本并只向运行时暴露最新版本', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const first = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    packageContent: 'current-v1',
    manifest: { ...workflowPluginInput().manifest, version: '1.0.0' },
  });
  await service.enableVersion(first.id);
  const second = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    packageContent: 'current-v2',
    manifest: { ...workflowPluginInput().manifest, version: '2.0.0' },
  });
  await service.enableVersion(second.id);

  assert.equal((await service.getVersion(first.id)).status, 'RETIRED');
  assert.equal((await service.listAccessibleVersions('tenant-1')).map((item) => item.id).join(','), second.id);
  assert.equal((await service.getVersion(first.id)).packageSha256.length > 0, true);
  await assert.rejects(
    () => service.enableVersion(first.id),
    (error: any) => error.errorCode === 'RESOURCE_VERSION_CONFLICT',
  );
});

test('用户插件新版本必须严格高于已导入版本', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const first = await service.importVersion('tenant-1', workflowPluginInput());

  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      packageContent: 'package-0.9.0',
      manifest: { ...workflowPluginInput().manifest, version: '0.9.0' },
    }),
    (error: any) => error.errorCode === 'VALIDATION_FAILED'
      && error.details?.previousVersion === first.version
      && error.details?.nextVersion === '0.9.0',
  );

  const next = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    packageContent: 'package-1.1.0',
    manifest: { ...workflowPluginInput().manifest, version: '1.1.0' },
  });
  assert.equal(next.version, '1.1.0');
});

test('内置插件仍需权限审批后才能启用', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const input = workflowPluginInput();
  const imported = await service.importVersion('SYSTEM', {
    ...input,
    manifest: { ...input.manifest, source: 'BUILTIN' },
  }, 'BUILTIN');
  assert.equal(imported.status, 'PENDING_APPROVAL');
  await assert.rejects(() => service.enableVersion(imported.id), /权限尚未完成审批/);
  const approved = await service.approvePermissions(imported.id, ['network.http']);
  assert.equal(approved.permissionApprovalStatus, 'APPROVED');
  assert.equal((await service.enableVersion(approved.id)).status, 'ENABLED');
});

test('刷新市场会把已存在的用户插件待审批记录迁移为手动启用', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const input = workflowPluginInput();
  const imported = await service.importVersion('tenant-1', input);
  records.set(imported.id, {
    ...imported,
    status: 'PENDING_APPROVAL',
    permissionApprovalStatus: 'PENDING',
    approvedPermissions: [],
  });

  const refreshed = await service.importVersion('tenant-1', input);
  assert.equal(refreshed.id, imported.id);
  assert.equal(refreshed.status, 'DISABLED');
  assert.equal(refreshed.permissionApprovalStatus, 'NOT_REQUIRED');
  assert.deepEqual(refreshed.approvedPermissions, imported.manifest.permissions);
  assert.equal((await service.enableVersion(refreshed.id)).status, 'ENABLED');
});

test('统一插件拒绝任意可执行资源和缺失资源', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  await assert.rejects(
    () => service.importVersion('tenant-1', { ...workflowPluginInput(), resources: {} }),
    /资源缺失/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      resources: {
        ...workflowPluginInput().resources,
        'scripts/run.js': 'console.log(1)',
      },
    }),
    /普通插件不得携带可执行代码/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), source: 'BUILTIN' },
    }),
    /安装通道决定/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), unexpected: true },
    }),
    /未知字段/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), compatibility: { products: ['legacy'] } },
    }),
    /未知字段/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), logoUrl: '../private/logo.svg' },
    }),
    /不能包含 \.\./,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...workflowPluginInput(),
      manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), logoSquareUrl: '../private/logo-square.svg' },
    }),
    (error: any) => error.errorCode === 'VALIDATION_FAILED' && error.details?.path === 'logoSquareUrl',
  );
});

test('Agent 脚本资源必须来自官方签名内置包并校验摘要', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const script = '\uFEFFWrite-Output "ok"\n';
  const sha256 = createHash('sha256').update(script, 'utf8').digest('hex');
  const base = workflowPluginInput();
  const input = {
    ...base,
    manifest: {
      ...base.manifest,
      source: 'BUILTIN' as const,
      trust: 'OFFICIAL_SIGNED' as const,
      support: 'OFFICIAL' as const,
      resources: {
        ...base.manifest.resources,
        agentScripts: {
          deploy: {
            path: 'agent-scripts/deploy.ps1',
            platform: 'windows' as const,
            interpreter: 'powershell' as const,
            minInterpreterVersion: '2.0',
            sha256,
            maxTimeoutSeconds: 600,
            writeEffect: true,
          },
        },
      },
    },
    resources: { ...base.resources, 'agent-scripts/deploy.ps1': script },
  };
  const imported = await service.importVersion('SYSTEM', input, 'BUILTIN');
  assert.equal(imported.resourceSha256['agent-scripts/deploy.ps1'], `sha256:${sha256}`);
  assert.equal(imported.manifest.resources.agentScripts?.deploy.sha256, sha256);

  await assert.rejects(
    () => service.importVersion('SYSTEM', { ...input, resources: { ...input.resources, 'agent-scripts/deploy.ps1': `${script}x` } }, 'BUILTIN'),
    /脚本摘要校验失败/,
  );
  await assert.rejects(
    () => service.importVersion('tenant-1', { ...input, manifest: { ...input.manifest, source: 'USER' as const, trust: 'UNSIGNED' as const } }),
    /只允许来自已验证的官方签名内置插件包/,
  );
});

test('credential.acquire 必须使用注册表定义的输入和输出 Schema ID', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const base = workflowPluginInput();
  const manifest = {
    ...base.manifest,
    pluginId: 'test.browser.credential',
    capabilities: [{
      key: 'credential.acquire',
      contractVersion: 'v1',
      actionContractId: 'credential.acquire.v1',
      riskLevel: 'HIGH',
      executionLocations: ['CONTROL_PLANE'],
    }],
    resources: { workflows: { 'credential.acquire': 'workflows/acquire.json' } },
    credentialAcquire: {
      inputContractVersion: 'gcac.deployment-input/v1',
      loginUrl: 'https://login.example.test/sign-in',
      allowedOrigins: ['https://login.example.test'],
      output: {
        version: 'credential.output/v1',
        parameters: {
          sessionId: { secretType: 'session_id', required: true, delivery: { location: 'cookie', name: 'session_id' } },
        },
      },
    },
  };

  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...base,
      packageContent: 'invalid-credential-schema-ids',
      manifest,
      resources: { ...base.resources, 'workflows/acquire.json': '{}' },
    }),
    /必须是 gcac\.credential-acquire-input\/v1/,
  );

  await assert.rejects(
    () => service.importVersion('tenant-1', {
      ...base,
      packageContent: 'invalid-credential-output-schema-id',
      manifest: {
        ...manifest,
        credentialAcquire: {
          ...manifest.credentialAcquire,
          inputContractVersion: 'gcac.credential-acquire-input/v1',
        },
      },
      resources: { ...base.resources, 'workflows/acquire.json': '{}' },
    }),
    /必须是 gcac\.credential-output\/v1/,
  );
});

test('统一插件接受声明式 inputContracts 资源', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const base = workflowPluginInput();
  const imported = await service.importVersion('tenant-1', {
    ...base,
    manifest: {
      ...base.manifest,
      resources: {
        ...base.manifest.resources,
        inputContracts: { 'certificate.deploy': 'contracts/deploy.json' },
      },
    },
    resources: {
      ...base.resources,
      'contracts/deploy.json': JSON.stringify({ apiVersion: 'gcac.deployment-input/v1', variables: {}, connections: {}, credentials: {}, artifacts: {} }),
    },
  });

  assert.equal(imported.pluginId, 'test.device.workflow');
});

test('未声明 inputContracts 的旧 Manifest 规范化不写入空字段且重复导入保持同一摘要', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const input = workflowPluginInput();

  const first = await service.importVersion('tenant-1', input);
  const resources = first.manifest.resources as Record<string, unknown>;
  assert.equal(Object.hasOwn(resources, 'inputContracts'), false);

  const second = await service.importVersion('tenant-1', input);
  assert.equal(second.id, first.id);
  assert.equal(second.manifestSha256, first.manifestSha256);
  assert.equal(second.packageSha256, first.packageSha256);
});

test('统一插件在导入阶段拒绝无效接入配方，并接受完整的声明式配方', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const base = workflowPluginInput();
  await assert.rejects(() => service.importVersion('tenant-1', {
    ...base,
    manifest: {
      ...base.manifest,
      resources: { ...base.manifest.resources, onboarding: { applicationAsset: 'onboarding/application-asset.json' } },
    },
    resources: { ...base.resources, 'onboarding/application-asset.json': '{}' },
  }), /接入配方无效/);

  const imported = await service.importVersion('tenant-1', onboardingPluginInput());
  assert.equal(imported.pluginId, 'test.device.workflow');
  assert.equal((await service.enableVersion(imported.id)).status, 'ENABLED');
});

test('Trusted JS 插件 Manifest 必须失败关闭', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  await assert.rejects(
    () => service.importVersion('tenant-1', trustedJsPluginInput()),
    /必须是 AGENT_PLAN、WORKFLOW_DSL 之一/,
  );
});

test('统一插件 Manifest 拒绝宿主 Provider 元数据', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  for (const field of ['providerKey', 'supportedProducts', 'supportedOperations']) {
    await assert.rejects(
      () => service.importVersion('tenant-1', {
        ...workflowPluginInput(),
        manifest: {
          ...(workflowPluginInput().manifest as Record<string, unknown>),
          [field]: field === 'providerKey' ? 'cloud.example' : ['certificate.deploy'],
        },
      }),
      /包含未知字段/,
    );
  }
});

test('统一插件目录保留正交分类和能力声明', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const imported = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), permissions: [], productCategory: 'WEB_SITE' },
  });
  const [item] = await service.listCatalog('tenant-1');
  const filtered = await service.listCatalog('tenant-1', 'zh-CN', { productCategory: 'WEB_SITE' });
  const excluded = await service.listCatalog('tenant-1', 'zh-CN', { productCategory: 'NETWORK_GATEWAY' });
  assert.equal(imported.status, 'DISABLED');
  assert.equal(item?.runtime, 'WORKFLOW_DSL');
  assert.equal(item?.scope, 'BOTH');
  assert.equal(item?.source, 'USER');
  assert.equal(item?.logoUrl, `/api/v1/plugin-versions/${encodeURIComponent(imported.id)}/resources/logos/horizontal`);
  assert.equal(item?.logoSquareUrl, `/api/v1/plugin-versions/${encodeURIComponent(imported.id)}/resources/logos/square`);
  assert.equal(item?.capabilities[0]?.key, 'certificate.deploy');
  assert.equal(item?.pluginVersionId, imported.id);
  assert.equal(item?.productCategory, 'WEB_SITE');
  assert.deepEqual(filtered.map((entry) => entry.pluginVersionId), [imported.id]);
  assert.deepEqual(excluded, []);
  assert.equal(item?.packageSha256, imported.packageSha256);
  assert.equal(item?.manifestSha256, imported.manifestSha256);
  assert.deepEqual(item?.resourceSha256, imported.resourceSha256);
});

test('统一插件目录同一插件只返回最高语义版本', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), permissions: [], version: '1.9.0' },
  });
  await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    packageContent: 'package-1.10.0',
    manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), permissions: [], version: '1.10.0' },
  });

  const catalog = await service.listCatalog('tenant-1');

  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.version, '1.10.0');
});

test('统一插件目录对租户展示系统注册表中的最新内置版本', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const base = workflowPluginInput();
  await service.importVersion('tenant-1', {
    ...base,
    manifest: { ...(base.manifest as Record<string, unknown>), source: 'BUILTIN', permissions: [], version: '1.1.23' },
  }, 'BUILTIN');
  await service.importVersion('SYSTEM', {
    ...base,
    packageContent: 'system-package-1.1.25',
    manifest: { ...(base.manifest as Record<string, unknown>), source: 'BUILTIN', permissions: [], version: '1.1.25' },
  }, 'BUILTIN');

  const catalog = await service.listCatalog('tenant-1');

  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.version, '1.1.25');
});

test('已退休的内置同版本不遮蔽仍可用的用户插件版本', async () => {
  const records = new Map<string, UnifiedPluginVersionRecord>();
  const service = new UnifiedPluginsApplicationService(memoryRepository(records));
  const userVersion = await service.importVersion('tenant-1', workflowPluginInput());
  await service.enableVersion(userVersion.id);
  const builtinVersion = await service.importVersion('SYSTEM', {
    ...workflowPluginInput(),
    packageContent: 'builtin-package',
    manifest: { ...workflowPluginInput().manifest, source: 'BUILTIN' },
  }, 'BUILTIN');
  const approvedBuiltin = await service.approvePermissions(builtinVersion.id, ['network.http']);
  await service.enableVersion(approvedBuiltin.id);
  records.set(approvedBuiltin.id, { ...approvedBuiltin, status: 'RETIRED' });

  const accessible = await service.listAccessibleVersions('tenant-1');
  assert.equal(accessible.find((version) => version.pluginId === 'test.device.workflow')?.source, 'USER');
});

test('统一插件目录跳过缺失资源的坏版本并回退到上一个可用版本', async () => {
  const base = workflowPluginInput();
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map([
    ['broken-version', {
      id: 'broken-version',
      tenantId: 'SYSTEM',
      ownerType: 'SYSTEM',
      pluginId: 'test.device.workflow',
      version: '1.1.0',
      source: 'BUILTIN',
      runtime: 'WORKFLOW_DSL',
      scope: 'BOTH',
      trust: 'OFFICIAL_SIGNED',
      support: 'OFFICIAL',
      manifest: {
        ...(base.manifest as Record<string, unknown>),
        source: 'BUILTIN',
        permissions: [],
        version: '1.1.0',
        defaultLocale: 'zh-CN',
        resources: {
          ...(base.manifest as Record<string, any>).resources,
          locales: builtinLocaleManifestResources(),
        },
      } as unknown as UnifiedPluginVersionRecord['manifest'],
      packageSha256: 'sha256:broken',
      manifestSha256: 'sha256:broken-manifest',
      resourceSha256: {
        'workflows/deploy.json': 'sha256:missing',
        'locales/zh-CN.json': 'sha256:missing-locale',
      },
      resources: {},
      status: 'ENABLED',
      permissionApprovalStatus: 'NOT_REQUIRED',
      approvedPermissions: [],
      validationReport: {
        valid: true,
        errors: [],
        warnings: [],
        manifestSha256: 'sha256:broken-manifest',
        resourceSha256: {
          'workflows/deploy.json': 'sha256:missing',
          'locales/zh-CN.json': 'sha256:missing-locale',
        },
      },
      createdAt: '2026-08-06T10:00:00.000Z',
      updatedAt: '2026-08-06T10:00:00.000Z',
    }],
    ['healthy-version', {
      id: 'healthy-version',
      tenantId: 'SYSTEM',
      ownerType: 'SYSTEM',
      pluginId: 'test.device.workflow',
      version: '1.0.0',
      source: 'BUILTIN',
      runtime: 'WORKFLOW_DSL',
      scope: 'BOTH',
      trust: 'OFFICIAL_SIGNED',
      support: 'OFFICIAL',
      manifest: {
        ...(base.manifest as Record<string, unknown>),
        source: 'BUILTIN',
        permissions: [],
        version: '1.0.0',
        defaultLocale: 'zh-CN',
        resources: {
          ...(base.manifest as Record<string, any>).resources,
          locales: builtinLocaleManifestResources(),
        },
      } as unknown as UnifiedPluginVersionRecord['manifest'],
      packageSha256: 'sha256:healthy',
      manifestSha256: 'sha256:healthy-manifest',
      resourceSha256: {
        'workflows/deploy.json': 'sha256:healthy-resource',
        'locales/zh-CN.json': 'sha256:healthy-locale',
      },
      resources: {
        'workflows/deploy.json': '{}',
        ...builtinLocaleResources(),
      },
      status: 'ENABLED',
      permissionApprovalStatus: 'NOT_REQUIRED',
      approvedPermissions: [],
      validationReport: {
        valid: true,
        errors: [],
        warnings: [],
        manifestSha256: 'sha256:healthy-manifest',
        resourceSha256: {
          'workflows/deploy.json': 'sha256:healthy-resource',
          'locales/zh-CN.json': 'sha256:healthy-locale',
        },
      },
      createdAt: '2026-08-05T10:00:00.000Z',
      updatedAt: '2026-08-05T10:00:00.000Z',
    }],
  ])));

  const catalog = await service.listCatalog('tenant-1');

  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.pluginVersionId, 'healthy-version');
  assert.equal(catalog[0]?.version, '1.0.0');
});

test('统一插件升级差异和退休状态可追踪', async () => {
  const service = new UnifiedPluginsApplicationService(memoryRepository(new Map()));
  const first = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    manifest: { ...(workflowPluginInput().manifest as Record<string, unknown>), permissions: [], version: '1.0.0' },
  });
  const second = await service.importVersion('tenant-1', {
    ...workflowPluginInput(),
    packageContent: 'package-v2',
    manifest: {
      ...(workflowPluginInput().manifest as Record<string, unknown>),
      permissions: ['network.http'],
      version: '2.0.0',
      capabilities: [
        ...((workflowPluginInput().manifest as Record<string, unknown>).capabilities as unknown[]),
        {
          key: 'certificate.rollback', contractVersion: 'v1', actionContractId: 'certificate.rollback.v1',
          riskLevel: 'HIGH', executionLocations: ['CONTROL_PLANE'],
        },
      ],
    },
  });
  const diff = await service.getUpgradeDiff(first.id, second.id);
  assert.deepEqual(diff.addedCapabilities, ['certificate.rollback']);
  assert.deepEqual(diff.addedPermissions, ['network.http']);
  assert.equal(diff.requiresApproval, true);
  assert.equal((await service.retireVersion(first.id)).status, 'RETIRED');
});

function workflowPluginInput() {
  return {
    manifest: {
      apiVersion: 'gcac.plugin-manifest/v1',
      kind: 'GcacPlugin',
      pluginId: 'test.device.workflow',
      version: '1.0.0',
      displayNameKey: 'plugin.test.device.name',
      publisher: 'test',
      runtime: 'WORKFLOW_DSL',
      source: 'USER',
      scope: 'BOTH',
      trust: 'UNSIGNED',
      support: 'SELF_MANAGED',
      capabilities: [{
        key: 'certificate.deploy',
        contractVersion: 'v1',
        actionContractId: 'certificate.deploy.v1',
        riskLevel: 'HIGH',
        executionLocations: ['CONTROL_PLANE', 'GATEWAY'],
      }],
      permissions: ['network.http'],
      resources: {
        logos: { horizontal: 'logos/logo.svg', square: 'logos/logo-square.svg' },
        workflows: { 'certificate.deploy': 'workflows/deploy.json' },
      },
    },
    resources: {
      'logos/logo.svg': '<svg viewBox="0 0 72 48"><rect width="72" height="48" fill="#1f6feb"/></svg>',
      'logos/logo-square.svg': '<svg viewBox="0 0 72 72"><rect width="72" height="72" fill="#1f6feb"/></svg>',
      'workflows/deploy.json': '{}',
    },
    packageContent: 'package',
  };
}

function onboardingPluginInput() {
  const base = workflowPluginInput();
  return {
    ...base,
    packageContent: 'valid-onboarding-package',
    manifest: {
      ...base.manifest,
      defaultLocale: 'zh-CN',
      capabilities: [
        ...(base.manifest.capabilities as unknown[]),
        {
          key: 'application.discover', contractVersion: 'v1', actionContractId: 'application.discover.v1',
          riskLevel: 'LOW', executionLocations: ['CONTROL_PLANE'],
        },
      ],
      resources: {
        ...base.manifest.resources,
        workflows: {
          ...base.manifest.resources.workflows,
          'application.discover': 'workflows/discover.json',
        },
        locales: { 'zh-CN': 'locales/zh-CN.json' },
        onboarding: { applicationAsset: 'onboarding/application-asset.json' },
      },
    },
    resources: {
      ...base.resources,
      'workflows/discover.json': '{}',
      'locales/zh-CN.json': JSON.stringify({ 'plugin.test.device.name': '测试设备' }),
      'onboarding/application-asset.json': JSON.stringify({
        protocol: 'gcac.application-onboarding/v1', platformKey: 'test.direct', displayNameKey: 'plugin.test.device.name', supportStatus: 'SUPPORTED',
        deploymentMode: 'DIRECT_WORKFLOW', deviceSelection: 'NONE', forms: {},
        capabilities: { connectionTest: 'application.discover', discovery: 'application.discover', workflowExecution: 'certificate.deploy' },
        targetProjection: { targetType: 'tls.binding', displayFields: ['displayName'], identityFields: ['managedTargetId', 'configFingerprint'], selectableWhen: 'always' },
        certificate: { acceptedFormats: ['PEM'], requiredArtifacts: ['leaf', 'privateKey'], defaultVersion: 'LATEST_VALID' },
        commit: { executionSource: 'WORKFLOW', inputContract: 'certificate.deploy.v1' },
      }),
    },
  };
}

function trustedJsPluginInput() {
  return {
    manifest: {
      apiVersion: 'gcac.plugin-manifest/v1',
      kind: 'GcacPlugin',
      pluginId: 'builtin.cloud.aliyun.cdn',
      version: '1.0.0',
      displayNameKey: 'plugin.builtin.aliyun.cdn.name',
      publisher: 'GCAC',
      runtime: 'TRUSTED_JS',
      source: 'BUILTIN',
      scope: 'MANAGED',
      trust: 'OFFICIAL_SIGNED',
      support: 'OFFICIAL',
      capabilities: [{
        key: 'certificate.deploy',
        contractVersion: 'v1',
        actionContractId: 'certificate.deploy.v1',
        riskLevel: 'HIGH',
        executionLocations: ['CONTROL_PLANE'],
      }],
      permissions: ['certificate.deploy', 'runtime.execute_unknown_code'],
      resources: { runtimeEntrypoint: 'runtime/index.js' },
    },
    resources: { 'runtime/index.js': 'export default async function main() { return { ok: true }; }\n' },
    packageContent: 'trusted-js-package',
  };
}

function builtinLocaleResources() {
  return Object.fromEntries(hostLocales.map((locale) => [
    `locales/${locale}.json`,
    JSON.stringify({ 'plugin.test.device.name': '测试插件' }),
  ]));
}

function builtinLocaleManifestResources() {
  return Object.fromEntries(hostLocales.map((locale) => [locale, `locales/${locale}.json`]));
}

function memoryRepository(records: Map<string, UnifiedPluginVersionRecord>): UnifiedPluginsRepository {
  return {
    saveVersion: async (record) => {
      records.set(record.id, record);
      return record;
    },
    findVersion: async (id) => records.get(id),
    findByIdentity: async (tenantId, pluginId, version) => [...records.values()].find(
      (record) => record.tenantId === tenantId && record.pluginId === pluginId && record.version === version,
    ),
    listVersions: async (tenantId) => [...records.values()].filter((record) => record.tenantId === tenantId),
    listVersionsBySource: async (source) => [...records.values()].filter((record) => record.source === source),
    listAccessibleVersions: async (tenantId) => [...records.values()].filter(
      (record) => record.tenantId === tenantId || record.source === 'BUILTIN',
    ),
    countReferences: async () => ({ bindings: 0, assignments: 0, hosts: 0, serviceAssets: 0, deviceAssets: 0, total: 0 }),
  };
}
