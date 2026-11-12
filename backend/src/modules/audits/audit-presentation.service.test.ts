import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AuditLogEntity } from '../../persistence/entities/audit-log.entity.js';
import type { CertificatesRepository } from '../certificates/repository/certificates.repository.js';
import { AuditPresentationService, buildAuditPresentationContext, emptyAuditPresentationContext, presentAuditLog } from './audit-presentation.service.js';

function audit(input: Partial<AuditLogEntity>): AuditLogEntity {
  return {
    id: 'aud_test',
    tenantId: 'tenant_test',
    eventType: 'audit.event',
    actorType: 'user',
    actorId: 'user_admin',
    action: 'audit.read',
    resourceType: 'auditLog',
    resourceId: 'audit_log_internal_id',
    result: 'success',
    riskLevel: 'low',
    createdAt: '2026-08-15T00:00:00.000Z',
    ...input,
  };
}

describe('AuditPresentationService 业务摘要', () => {
  it('将任务类型翻译为后台任务用途', () => {
    const result = presentAuditLog(audit({
      eventType: 'task.created',
      action: 'task.create',
      resourceType: 'task',
      resourceId: 'task_internal_id',
      detail: { taskType: 'PLUGIN_REFERENCE_REFRESH' },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'taskCreated');
    assert.equal(result.presentation.params.taskType, 'PLUGIN_REFERENCE_REFRESH');
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /task_internal_id/);
  });

  it('将权限拒绝翻译为缺少权限的业务原因', () => {
    const result = presentAuditLog(audit({
      eventType: 'permission.denied',
      action: 'task.read',
      resourceType: 'task',
      resourceId: 'task_internal_id',
      actorId: 'external_ids_source_internal_user',
      result: 'denied',
      detail: { reason: 'no allow policy' },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'permissionDenied');
    assert.deepEqual(result.presentation.params, {
      permissionReason: 'no allow policy',
      permissionAction: 'task.read',
    });
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /external_ids|task_internal_id/);
  });

  it('将保留的权限拒绝类型明确展示', () => {
    const result = presentAuditLog(audit({
      eventType: 'permission.denied',
      action: 'certificate.delete',
      resourceType: 'certificate',
      result: 'denied',
      detail: { reason: 'explicit business deny' },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.params.permissionReason, 'explicit business deny');
  });

  it('将 Secret purpose 翻译为凭据用途且不泄露 Secret 引用', () => {
    const result = presentAuditLog(audit({
      eventType: 'secret.used',
      action: 'secret.resolve.service',
      resourceType: 'secret',
      resourceId: 'sec_internal_id',
      actorId: 'ids_external_source',
      detail: {
        purpose: 'certificate.deployment.private_key',
        secretRef: 'secret://password/sec_internal_id#current',
      },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'secretUsed');
    assert.equal(result.presentation.params.purpose, 'certificate.deployment.private_key');
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /sec_internal_id|secret:\/\//);
  });

  it('展示层过滤 Secret 和默认权限拒绝，但保留显式权限阻断', async () => {
    const service = new AuditPresentationService({
      deploymentPlans: { getPlan: async () => undefined, listTargetsByPlan: async () => [] } as never,
      assets: { listServiceAssets: async () => ({ items: [], page: 1, pageSize: 1000, total: 0 }) } as never,
      bindings: { listCertificateBindings: async () => ({ items: [], page: 1, pageSize: 1000, total: 0 }) } as never,
    });
    const visible = await service.present('tenant_test', [
      audit({
        id: 'aud_http_header',
        eventType: 'secret.used',
        action: 'secret.resolve.service',
        resourceType: 'secret',
        detail: { purpose: 'http.header' },
      }),
      audit({
        id: 'aud_permission_default',
        eventType: 'permission.denied',
        action: 'task.read',
        resourceType: 'task',
        result: 'denied',
        detail: { reason: 'no allow policy' },
      }),
      audit({
        id: 'aud_permission_explicit',
        eventType: 'permission.denied',
        action: 'task.delete',
        resourceType: 'task',
        result: 'denied',
        detail: { reason: 'explicit deny' },
      }),
      audit({
        id: 'aud_visible',
        eventType: 'task.created',
        action: 'task.create',
        resourceType: 'task',
      }),
    ]);

    assert.deepEqual(visible.map((item) => item.id), ['aud_permission_explicit', 'aud_visible']);
  });

  it('将外部登录翻译为身份源登录', () => {
    const result = presentAuditLog(audit({
      eventType: 'auth.external_login.success',
      action: 'auth.external_login',
      resourceType: 'identitySource',
      resourceId: 'ids_internal_id',
      actorId: 'external_ids_source_internal_user',
      detail: { sourceType: 'active_directory' },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'authExternalLoginSuccess');
    assert.equal(result.presentation.params.sourceType, 'active_directory');
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /external_ids|ids_internal_id/);
  });

  it('优先使用 detail 中的对象名称', () => {
    const result = presentAuditLog(audit({
      eventType: 'automation.updated',
      action: 'automation.update',
      resourceType: 'automation',
      resourceId: 'aut_internal_id',
      detail: { after: { name: '证书自动部署（aut_internal_id）' } },
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'generic');
    assert.equal(result.presentation.params.resourceName, '证书自动部署');
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /aut_internal_id/);
  });

  it('未知类型仍只显示业务类型，不回退为内部对象 ID', () => {
    const result = presentAuditLog(audit({
      eventType: 'future.internal_action',
      action: 'future.internal_action',
      resourceType: 'futureResource',
      resourceId: 'future_internal_id',
    }), emptyAuditPresentationContext());

    assert.equal(result.presentation.kind, 'generic');
    assert.deepEqual(result.presentation.params, {});
  });

  it('从证书资产和版本数据库关联翻译已删除的证书产物', async () => {
    const asset = {
      id: 'certasset_test',
      name: '*.example.com',
      primaryDomain: '*.example.com',
      sans: ['*.example.com'],
      sourceType: 'manual' as const,
      status: 'active' as const,
      tags: [],
      createdBy: 'user_admin',
      createdAt: '2026-08-15T00:00:00.000Z',
      updatedAt: '2026-08-15T00:00:00.000Z',
    };
    const version = {
      id: 'certver_test',
      certificateAssetId: asset.id,
      versionNo: 3,
      commonName: '*.example.com',
      sans: ['*.example.com'],
      issuer: { raw: 'issuer' },
      subject: { raw: 'subject' },
      serialNumber: 'serial',
      notBefore: '2026-08-15T00:00:00.000Z',
      notAfter: '2027-08-15T00:00:00.000Z',
      fingerprintSha256: 'fingerprint',
      publicKeyAlgorithm: 'RSA',
      signatureAlgorithm: 'SHA256',
      leafStorageRef: 'storage://certificate',
      chainCertificateRefs: [],
      chainOrder: [],
      chainDiagnostics: [],
      chainStatus: 'valid' as const,
      deployable: true,
      sourceType: 'manual' as const,
      activationState: 'promoted' as const,
      status: 'active' as const,
      createdBy: 'user_admin',
      createdAt: '2026-08-15T00:00:00.000Z',
    };
    const certificates = {
      listAssets: async () => ({ items: [], page: 1, pageSize: 1000, total: 0 }),
      listVersions: async () => ({ items: [], page: 1, pageSize: 1000, total: 0 }),
      listFormats: async () => ({ items: [], page: 1, pageSize: 1000, total: 0 }),
      getAsset: async (id: string) => id === asset.id ? asset : undefined,
      getVersion: async (id: string) => id === version.id ? version : undefined,
      getFormat: async () => undefined,
    } as unknown as CertificatesRepository;
    const log = audit({
      action: 'certificate.format.delete',
      eventType: 'certificate.imported',
      resourceType: 'certificate_version_format',
      resourceId: 'certfmt_deleted',
      detail: { certificateVersionId: version.id, format: 'pem' },
    });
    const context = await buildAuditPresentationContext({
      tenantId: 'tenant_test',
      auditLogs: [log],
      deploymentPlans: {
        getPlan: async () => undefined,
        listTargetsByPlan: async () => [],
      } as never,
      applicationAssets: [],
      bindings: [],
      certificates,
    });

    const result = presentAuditLog(log, context);
    assert.equal(result.presentation.kind, 'generic');
    assert.equal(result.presentation.params.resourceName, '*.example.com v3 / PEM');
    assert.doesNotMatch(JSON.stringify(result.presentation.params), /certfmt_|certver_/);
  });

  it('仪表盘上下文只查询审计引用的 Secret 并复用预加载证书', async () => {
    let secretListCalls = 0;
    let certificateListCalls = 0;
    const secretLog = audit({
      id: 'aud_secret_version',
      eventType: 'secret.version.created',
      action: 'secret.version.create',
      resourceType: 'secret_version',
      resourceId: 'secv_referenced',
      detail: { secretId: 'sec_referenced', versionNo: 1 },
    });
    const certificateLog = audit({
      id: 'aud_certificate_version',
      eventType: 'certificate.imported',
      action: 'certificate.import',
      resourceType: 'certificate_version',
      resourceId: 'certver_referenced',
      detail: { certificateAssetId: 'certasset_referenced' },
    });
    const certificateAsset = {
      id: 'certasset_referenced',
      name: '*.example.com',
      primaryDomain: '*.example.com',
      sans: ['*.example.com'],
      sourceType: 'manual',
      status: 'active',
      tags: [],
      createdBy: 'user_admin',
      createdAt: '2026-08-15T00:00:00.000Z',
      updatedAt: '2026-08-15T00:00:00.000Z',
    } as never;
    const certificateVersion = {
      id: 'certver_referenced',
      certificateAssetId: 'certasset_referenced',
      versionNo: 2,
      commonName: '*.example.com',
      sans: ['*.example.com'],
      status: 'active',
    } as never;
    const context = await buildAuditPresentationContext({
      tenantId: 'tenant_test',
      auditLogs: [secretLog, certificateLog],
      deploymentPlans: {
        getPlan: async () => undefined,
        listTargetsByPlan: async () => [],
      } as never,
      applicationAssets: [],
      bindings: [],
      secrets: {
        listMetadata: async () => {
          secretListCalls += 1;
          return [];
        },
        getMetadata: async () => ({ id: 'sec_referenced', name: '部署凭据' }),
        listSecretVersions: async () => [{ id: 'secv_referenced', secretId: 'sec_referenced', versionNo: 1 }],
      } as never,
      certificates: {
        listAssets: async () => {
          certificateListCalls += 1;
          return { items: [], page: 1, pageSize: 1000, total: 0 };
        },
        listVersions: async () => {
          certificateListCalls += 1;
          return { items: [], page: 1, pageSize: 1000, total: 0 };
        },
        listFormats: async () => {
          certificateListCalls += 1;
          return { items: [], page: 1, pageSize: 1000, total: 0 };
        },
        getAsset: async () => undefined,
        getVersion: async () => undefined,
        getFormat: async () => undefined,
      } as never,
      labelScope: 'referenced',
      preloadedCertificateAssets: [certificateAsset],
      preloadedCertificateVersions: [certificateVersion],
    });

    assert.equal(secretListCalls, 0);
    assert.equal(certificateListCalls, 0);
    assert.equal(presentAuditLog(secretLog, context).presentation.params.resourceName, '部署凭据 v1');
    assert.equal(presentAuditLog(certificateLog, context).presentation.params.resourceName, '*.example.com v2');
  });
});
