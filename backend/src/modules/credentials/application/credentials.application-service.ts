import { AppError } from '../../../common/errors/app-error.js';
import type { DatabasePort } from '../../../database/database-port.js';
import { PgliteDatabase } from '../../../database/pglite-database.js';
import type { AuditLogEntity } from '../../../persistence/entities/audit-log.entity.js';
import type { CredentialKind, CredentialProfileEntity } from '../../../persistence/entities/credential-profile.entity.js';
import { PgDocumentRepository } from '../../../persistence/repositories/pg-document-repository.js';
import { newId } from '../../../shared/id.js';
import type { RequestContext, SecretType } from '../../../shared/security-types.js';
import { AuditService } from '../../audits/audit.service.js';
import { parseSecretRef } from '../../secrets/secret-ref.js';
import type { SecretService } from '../../secrets/secret.service.js';
import type { CreateCredentialProfileRequestDto, CredentialSecretValueInput, RotateCredentialProfileRequestDto, UpdateCredentialProfileRequestDto } from '../dto/credentials.dto.js';
import { CredentialsDomainService, getCredentialSlotRules, type CloudCredentialContract } from '../domain/credentials.domain-service.js';
import { CredentialsRepository } from '../repository/credentials.repository.js';

export interface CloudCredentialContractResolution {
  providerKey: string;
  pluginVersionId: string;
  contract: CloudCredentialContract;
}

export interface CloudCredentialContractResolver {
  resolve(
    tenantId: string,
    selector: { providerKey?: string; pluginVersionId?: string; contract?: unknown },
  ): Promise<CloudCredentialContractResolution>;
}

export class CredentialsApplicationService {
  constructor(
    private readonly repository = new CredentialsRepository(),
    private readonly domain = new CredentialsDomainService(),
    private readonly db: DatabasePort = new PgliteDatabase(),
    private readonly secrets?: SecretService,
    private readonly audit?: AuditService,
    private cloudContractResolver?: CloudCredentialContractResolver,
  ) {}

  /** 中文说明：应用装配完成插件目录后注入解析器，避免凭据域维护厂商分派表。 */
  setCloudCredentialContractResolver(resolver: CloudCredentialContractResolver): void {
    this.cloudContractResolver = resolver;
  }

  async list(tenantId: string, filters: { kind?: string; scopeType?: string; status?: string; search?: string } = {}) {
    const search = filters.search?.trim().toLowerCase();
    return (await this.repository.list(tenantId)).filter((item) => {
      if (filters.kind && item.kind !== filters.kind) return false;
      if (filters.scopeType && item.scopeType !== filters.scopeType) return false;
      if (filters.status && item.status !== filters.status) return false;
      if (search && !`${item.name} ${item.username ?? ''}`.toLowerCase().includes(search)) return false;
      return true;
    }).map(({ secretSlots: _secretSlots, createdBy: _createdBy, ...summary }) => summary);
  }

  async get(tenantId: string, credentialId: string) {
    const item = await this.repository.get(tenantId, credentialId);
    if (!item) throw new AppError('RESOURCE_NOT_FOUND', 'CredentialProfile 不存在', { credentialId });
    return item;
  }

  async create(tenantId: string, createdBy: string, input: CreateCredentialProfileRequestDto, context: RequestContext = {}) {
    const secrets = this.requireSecrets();
    const metadata = await this.resolveMetadata(tenantId, input.kind, input.metadata);
    try {
      return await this.db.transaction(async (tx) => {
      const secretSlots = await this.createSecretSlots(tx, secrets, tenantId, createdBy, { ...input, metadata }, context);
      const entity = this.domain.normalizeCreate(tenantId, createdBy, { ...input, metadata, secretSlots }, {
        id: newId('cred'),
        now: new Date().toISOString(),
      });
      const saved = await new CredentialsRepository(tx).save(entity);
      await credentialAudit(tx, this.audit).write({
        eventType: 'credential.created', actorType: 'user', actorId: createdBy,
        action: 'credential.create', resourceType: 'credential', resourceId: saved.id,
        result: 'success', riskLevel: 'high', context, failClosed: true,
        detail: { name: saved.name, kind: saved.kind, scopeType: saved.scopeType, scopeId: saved.scopeId, slots: Object.keys(saved.secretSlots) },
      });
      return saved;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('RESOURCE_ALREADY_EXISTS', '同名 CredentialProfile 已存在', { name: input.name });
      throw error;
    }
  }

  async rotate(tenantId: string, credentialId: string, actorId: string, input: RotateCredentialProfileRequestDto, context: RequestContext = {}) {
    const secrets = this.requireSecrets();
    return this.db.transaction(async (tx) => {
      const repository = new CredentialsRepository(tx);
      const current = await repository.get(tenantId, credentialId);
      if (!current) throw new AppError('RESOURCE_NOT_FOUND', 'CredentialProfile 不存在', { credentialId });
      if (current.version !== input.expectedVersion) throw new AppError('RESOURCE_VERSION_CONFLICT', 'CredentialProfile 版本冲突', { credentialId, expectedVersion: input.expectedVersion, actualVersion: current.version });
      const metadata = await this.resolveMetadata(tenantId, current.kind, current.metadata);
      await this.syncSecretSlotExposure(secrets, current, metadata, tx);
      const secretSlots = await this.updateSecretSlots(tx, secrets, current, actorId, input.secretValues, context, metadata);
      const updated = await repository.save(this.domain.normalizeUpdate(current, { secretSlots, metadata, expectedVersion: input.expectedVersion }, new Date().toISOString()));
      await credentialAudit(tx, this.audit).write({
        eventType: 'credential.rotated', actorType: 'user', actorId,
        action: 'credential.rotate', resourceType: 'credential', resourceId: credentialId,
        result: 'success', riskLevel: 'high', context, failClosed: true,
        detail: { slots: Object.keys(input.secretValues), version: updated.version },
      });
      return updated;
    });
  }

  async update(tenantId: string, credentialId: string, actorId: string, input: UpdateCredentialProfileRequestDto, context: RequestContext = {}) {
    try {
      return await this.db.transaction(async (tx) => {
        const repository = new CredentialsRepository(tx);
        const current = await repository.get(tenantId, credentialId);
        if (!current) throw new AppError('RESOURCE_NOT_FOUND', 'CredentialProfile 不存在', { credentialId });
        const secretValues = input.secretValues ?? {};
        const secretChanged = Object.keys(secretValues).length > 0;
        const metadata = await this.resolveMetadata(tenantId, current.kind, input.metadata ?? current.metadata);
        await this.syncSecretSlotExposure(this.requireSecrets(), current, metadata, tx);
        const secretSlots = secretChanged
          ? await this.updateSecretSlots(
            tx,
            this.requireSecrets(),
            current,
            actorId,
            secretValues,
            context,
            metadata,
          )
          : current.secretSlots;
        const recoveredStatus = current.status === 'error' && input.status === undefined ? 'disabled' : input.status;
        const updated = await repository.save(this.domain.normalizeUpdate(current, {
          ...input,
          secretSlots,
          metadata,
          status: recoveredStatus,
        }, new Date().toISOString()));
        const statusChanged = current.status !== updated.status;
        await credentialAudit(tx, this.audit).write({
          eventType: statusChanged ? 'credential.status_changed' : 'credential.updated',
          actorType: 'user', actorId,
          action: statusChanged ? 'credential.disable' : 'credential.update',
          resourceType: 'credential', resourceId: credentialId,
          result: 'success', riskLevel: statusChanged || secretChanged ? 'high' : 'medium', context, failClosed: true,
          detail: { version: updated.version, status: updated.status, slots: Object.keys(secretValues) },
        });
        return updated;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError('RESOURCE_ALREADY_EXISTS', '同名 CredentialProfile 已存在', { name: input.name });
      throw error;
    }
  }

  async delete(tenantId: string, credentialId: string, actorId: string, context: RequestContext = {}) {
    const usage = await this.repository.listUsage(tenantId, credentialId);
    if (usage.length > 0) {
      throw new AppError('RESOURCE_VERSION_CONFLICT', 'CredentialProfile 正在被使用，不能删除', {
        credentialId,
        usage,
      });
    }
    const secrets = this.requireSecrets();
    return this.db.transaction(async (tx) => {
      const repository = new CredentialsRepository(tx);
      const current = await repository.get(tenantId, credentialId);
      if (!current) throw new AppError('RESOURCE_NOT_FOUND', 'CredentialProfile 不存在', { credentialId });
      if (!await repository.delete(tenantId, credentialId)) throw new AppError('RESOURCE_NOT_FOUND', 'CredentialProfile 不存在', { credentialId });
      for (const secretRef of Object.values(current.secretSlots)) {
        if (await repository.countOtherProfilesUsingSecretRef(tenantId, credentialId, secretRef) > 0) continue;
        await secrets.deleteInTransaction(parseSecretRef(secretRef).secretId, actorId, tx, context);
      }
      await credentialAudit(tx, this.audit).write({
        eventType: 'credential.deleted', actorType: 'user', actorId,
        action: 'credential.delete', resourceType: 'credential', resourceId: credentialId,
        result: 'success', riskLevel: 'high', context, failClosed: true,
        detail: { name: current.name, kind: current.kind, slots: Object.keys(current.secretSlots) },
      });
      return { id: credentialId, deleted: true as const };
    });
  }

  async usage(tenantId: string, credentialId: string) {
    await this.get(tenantId, credentialId);
    const items = await this.repository.listUsage(tenantId, credentialId);
    return { credentialId, items, total: items.length };
  }

  private requireSecrets(): SecretService {
    if (!this.secrets) throw new AppError('CAPABILITY_MISSING', 'Credential Secret 服务未注册');
    return this.secrets;
  }

  private async updateSecretSlots(
    tx: DatabasePort,
    secrets: SecretService,
    current: CredentialProfileEntity,
    actorId: string,
    secretValues: Record<string, CredentialSecretValueInput>,
    context: RequestContext,
    metadata: Record<string, unknown> | undefined = current.metadata,
  ): Promise<Record<string, string>> {
    const rules = getCredentialSlotRules(current.kind, metadata);
    const secretSlots = { ...current.secretSlots };
    for (const [slot, secretValue] of Object.entries(secretValues)) {
      const rule = rules[slot];
      if (!rule) throw new AppError('VALIDATION_FAILED', '凭据包含未声明的 Secret Slot', { kind: current.kind, slot });
      const selectedType = selectSecretType(secretValue, rule.allowedTypes, slot);
      const existingRef = current.secretSlots[slot];
      if (existingRef) {
        const parsed = parseSecretRef(existingRef);
        if (parsed.type !== selectedType) throw new AppError('VALIDATION_FAILED', '轮换不能改变 Secret Slot 类型', { slot, expectedType: parsed.type, actualType: selectedType });
        await secrets.rotateInTransaction(parsed.secretId, requirePlainText(secretValue, slot), actorId, tx, context);
        continue;
      }
      const exposure = credentialSlotExposure(metadata, slot);
      const created = await secrets.createInTransaction({
        tenantId: current.tenantId,
        name: `${current.name}:${slot}`, type: selectedType, scopeType: current.scopeType, scopeId: current.scopeId,
        metadata: { credentialId: current.id, credentialKind: current.kind, credentialSlot: slot, exposure }, plainText: requirePlainText(secretValue, slot), createdBy: actorId,
      }, tx, context);
      secretSlots[slot] = created.secretRef;
    }
    return secretSlots;
  }

  private async syncSecretSlotExposure(
    secrets: SecretService,
    current: CredentialProfileEntity,
    metadata: Record<string, unknown> | undefined,
    tx: DatabasePort,
  ): Promise<void> {
    await Promise.all(Object.entries(current.secretSlots).map(([slot, secretRef]) => (
      secrets.updateMetadataInTransaction(parseSecretRef(secretRef).secretId, { exposure: credentialSlotExposure(metadata, slot) }, tx)
    )));
  }

  private async createSecretSlots(
    tx: DatabasePort,
    secrets: SecretService,
    tenantId: string,
    createdBy: string,
    input: CreateCredentialProfileRequestDto,
    context: RequestContext,
  ): Promise<Record<string, string>> {
    const rules = getCredentialSlotRules(input.kind, input.metadata);
    const secretSlots: Record<string, string> = {};
    for (const slot of Object.keys(input.secretValues)) if (!rules[slot]) throw new AppError('VALIDATION_FAILED', '凭据包含未声明的 Secret Slot', { kind: input.kind, slot });
    for (const [slot, rule] of Object.entries(rules)) {
      const secretValue = input.secretValues[slot];
      if (!secretValue) {
        if (rule.required) throw new AppError('VALIDATION_FAILED', '凭据缺少必填 Secret Slot', { kind: input.kind, slot });
        continue;
      }
      const type = selectSecretType(secretValue, rule.allowedTypes, slot);
      const exposure = credentialSlotExposure(input.metadata, slot);
      const created = await secrets.createInTransaction({
        tenantId,
        name: `${input.name}:${slot}`, type, scopeType: input.scopeType, scopeId: input.scopeId,
        metadata: { tenantId, credentialKind: input.kind, credentialSlot: slot, exposure }, plainText: requirePlainText(secretValue, slot), createdBy,
      }, tx, context);
      secretSlots[slot] = created.secretRef;
    }
    return secretSlots;
  }

  private async resolveMetadata(
    tenantId: string,
    kind: CredentialKind,
    metadata: Record<string, unknown> | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    if (kind !== 'CLOUD_PROVIDER') return metadata;
    const selector = {
      providerKey: typeof metadata?.providerKey === 'string' ? metadata.providerKey : undefined,
      pluginVersionId: typeof metadata?.pluginVersionId === 'string' ? metadata.pluginVersionId : undefined,
      contract: metadata?.credentialContract,
    };
    if (!this.cloudContractResolver) {
      if (selector.contract === undefined) {
        throw new AppError('VALIDATION_FAILED', 'CLOUD_PROVIDER 凭据必须绑定插件 Form credentialContract');
      }
      return metadata;
    }
    const resolved = await this.cloudContractResolver.resolve(tenantId, selector);
    if (selector.providerKey && selector.providerKey !== resolved.providerKey) {
      throw new AppError('VALIDATION_FAILED', '凭据 Provider 与插件 Manifest 不一致', {
        providerKey: selector.providerKey,
        manifestProviderKey: resolved.providerKey,
      });
    }
    if (selector.pluginVersionId && selector.pluginVersionId !== resolved.pluginVersionId) {
      throw new AppError('RESOURCE_VERSION_CONFLICT', '凭据绑定的 PluginVersion 已变化', {
        expectedPluginVersionId: selector.pluginVersionId,
        actualPluginVersionId: resolved.pluginVersionId,
      });
    }
    return {
      ...(metadata ?? {}),
      providerKey: resolved.providerKey,
      pluginVersionId: resolved.pluginVersionId,
      credentialContract: resolved.contract,
    };
  }
}

function credentialSlotExposure(metadata: Record<string, unknown> | undefined, slotName: string): 'PUBLIC_IDENTIFIER' | 'PROTECTED' {
  const contract = metadata?.credentialContract;
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return 'PROTECTED';
  const slots = (contract as Record<string, unknown>).slots;
  if (!Array.isArray(slots)) return 'PROTECTED';
  const slot = slots.find((item) => item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).name === slotName);
  return slot && typeof slot === 'object' && !Array.isArray(slot) && (slot as Record<string, unknown>).exposure === 'PUBLIC_IDENTIFIER'
    ? 'PUBLIC_IDENTIFIER'
    : 'PROTECTED';
}

function selectSecretType(input: CredentialSecretValueInput, allowedTypes: readonly SecretType[], slot: string): SecretType {
  const selected = input.type ?? allowedTypes[0];
  if (!selected || !allowedTypes.includes(selected)) throw new AppError('VALIDATION_FAILED', 'Secret Slot 类型不匹配', { slot, expectedTypes: allowedTypes, actualType: selected });
  return selected;
}

function requirePlainText(input: CredentialSecretValueInput, slot: string): string {
  if (typeof input.plainText !== 'string' || !input.plainText) throw new AppError('VALIDATION_FAILED', 'Secret Slot 明文不能为空', { slot });
  return input.plainText;
}

function credentialAudit(db: DatabasePort, audit?: AuditService): AuditService {
  return audit?.forDatabase(db) ?? new AuditService(new PgDocumentRepository<AuditLogEntity>(db, 'security.audit_logs'), undefined, undefined, db);
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; message?: unknown };
  return value.code === '23505' || (typeof value.message === 'string' && value.message.includes('unique constraint'));
}
