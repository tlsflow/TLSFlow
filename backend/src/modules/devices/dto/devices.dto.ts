export type ManagedDeviceCategory = 'SERVER' | 'NETWORK_APPLIANCE' | 'SECURITY_APPLIANCE' | 'CLOUD';
export type ManagedDeviceHealth = 'HEALTHY' | 'DEGRADED' | 'UNREACHABLE' | 'DISABLED' | 'UNKNOWN';
export type ManagedDeviceLivenessStatus = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
export type ManagedDeviceExtensionType = 'AGENT' | 'NETWORK_APPLIANCE';

export interface ManagedDeviceSummaryDto {
  id: string;
  displayName: string;
  category: ManagedDeviceCategory;
  productFamily: string;
  managementMethod: string;
  gatewayId?: string;
  managementAddress?: string;
  livenessStatus?: ManagedDeviceLivenessStatus;
  healthStatus?: ManagedDeviceHealth;
  livenessReasonCode?: string;
  livenessObservedAt?: string;
  livenessSignals?: import('../../liveness/schema/liveness.schema.js').DeviceLivenessSignal[];
  health: ManagedDeviceHealth;
  sourceStatus: string;
  softwareVersion?: string;
  controlVersion?: string;
  lastContactAt?: string;
  applicationAssetCount: number;
  capabilities: string[];
  extensionType: ManagedDeviceExtensionType;
  /** Agent 列表升级摘要字段；非 Agent 设备不返回这些字段。 */
  agentId?: string;
  agentRole?: string;
  upgradeAvailable?: boolean;
  targetVersion?: string;
}

export interface ManagedDeviceListQuery {
  page: number;
  pageSize: number;
  sort?: { field: string; direction: 'asc' | 'desc' };
  filter: Partial<Record<'category' | 'productFamily' | 'managementMethod' | 'health', string>>;
  authorizedHostIds?: string[];
}

export interface ManagedDevicePageDto {
  items: ManagedDeviceSummaryDto[];
  page: number;
  pageSize: number;
  total: number;
}

export type ManagedDeviceInformationValueType = 'TEXT' | 'STATUS' | 'DATETIME' | 'BOOLEAN' | 'NUMBER';

/** 标准分类必须使用至少包含一个命名空间分隔符的开放标识，不绑定任何厂商或产品。 */
export type ManagedDeviceSiteKind = `${string}${'.' | '-'}${string}`;
export const MANAGED_DEVICE_SITE_KIND_PATTERN = '^[a-z0-9]+(?:[.-][a-z0-9]+)+$';

export interface ManagedDeviceOverviewDto {
  deviceId: string;
  displayName: string;
  deviceType: string;
  productFamily?: string;
  managementMode: string;
  status: string;
  updatedAt: string;
}

export interface ManagedDeviceInformationFieldDto {
  key: string;
  value: string | number | boolean | null;
  valueType: ManagedDeviceInformationValueType;
  copyable?: boolean;
}

export interface ManagedDeviceInformationSectionDto {
  key: string;
  fields: ManagedDeviceInformationFieldDto[];
}

export interface ManagedDeviceBoundCertificateDto {
  certificateAssetId?: string;
  certificateVersionId?: string;
  name?: string;
  subject?: string;
  issuer?: string;
  notBefore?: string;
  notAfter?: string;
  fingerprintSha256?: string;
  status?: string;
}

export interface ManagedDeviceSiteBindingDto {
  id: string;
  bindingKey: string;
  bindingType: string;
  hostName?: string;
  status: string;
  certificate?: ManagedDeviceBoundCertificateDto;
  /** 运行时 TLS 握手得到的证书，不替换配置绑定证书。 */
  observedCertificate?: ManagedDeviceBoundCertificateDto;
  driftStatus?: 'SYNCED' | 'DRIFTED' | 'UNKNOWN' | string;
  deploymentTarget?: Record<string, unknown>;
  replacement: {
    allowed: boolean;
    managedTargetId?: string;
    reasonCode?: string;
  };
}

export interface ManagedDeviceSiteDto {
  id: string;
  siteAssetId: string;
  /** 站点所属框架实例，用于详情页按框架实例按需读取和展示。 */
  frameworkInstanceId?: string;
  managedTargetId?: string;
  kind: ManagedDeviceSiteKind;
  frameworkType: string;
  name: string;
  status?: string;
  endpoint?: {
    address?: string;
    hostName?: string;
    port?: number;
    protocol?: string;
  };
  configPath?: string;
  presentation?: {
    groupKey: string;
    groupLabelKey: string;
    typeLabelKey: string;
    groupLabel?: string;
    typeLabel?: string;
  };
  bindings: ManagedDeviceSiteBindingDto[];
  metadata: Record<string, unknown>;
}

export interface ManagedDeviceCertificateDto extends ManagedDeviceBoundCertificateDto {
  id: string;
}

export interface ManagedDeviceLogDto {
  id: string;
  eventType: string;
  result?: string;
  summary?: string;
  occurredAt: string;
  actorId?: string;
  metadata: Record<string, unknown>;
}

export type ManagedDeviceExtensionDto =
  | { type: 'AGENT'; agentId: string; agentType?: string }
  | { type: 'PLUGIN'; deviceAssetId: string; pluginVersionId?: string; pluginBindingId?: string }
  | { type: 'GENERIC'; rawType?: string };

export interface ManagedDevicePluginUiDto {
  pluginVersionId: string;
  pluginBindingId: string;
  pluginId: string;
  version: string;
  source: string;
  capabilities: string[];
  presentation?: Record<string, unknown>;
  messages: Record<string, string>;
}

export interface ManagedDeviceDetailDto extends ManagedDeviceSummaryDto {
  statusReason?: string;
  allowedActions: string[];
  publicSummary: {
    hostname?: string;
    osType: string;
    managementMode: string;
    updatedAt: string;
  };
  overview: ManagedDeviceOverviewDto;
  informationSections: ManagedDeviceInformationSectionDto[];
  frameworks: Array<Record<string, unknown>>;
  sites: ManagedDeviceSiteDto[];
  certificates: ManagedDeviceCertificateDto[];
  logs: ManagedDeviceLogDto[];
  /** 详情概览阶段只返回数量，具体资源由前端切换 Tab 后按需加载。 */
  resourceCounts?: {
    frameworks: number;
    sites: number;
    certificates: number;
    logs: number;
  };
  extension: ManagedDeviceExtensionDto;
  extensionSummary: Record<string, unknown>;
  pluginUi?: ManagedDevicePluginUiDto;
}

export type DeviceOnboardingKind = 'AGENT_INSTALL' | 'API_CONNECTION';
export type DevicePlatformSupportStatus = 'SUPPORTED' | 'PREVIEW' | 'UNSUPPORTED';
export type DeviceOnboardingFieldType = 'TEXT' | 'NUMBER' | 'BOOLEAN' | 'SECRET_INPUT' | 'SECRET_REF';

export interface DeviceOnboardingFieldDescriptor {
  key: string;
  type: DeviceOnboardingFieldType;
  required: boolean;
}

export interface DeviceOnboardingPlatformDescriptor {
  key: string;
  displayNameKey: string;
  supportDescriptionKey?: string;
  productFamily: string;
  managementMethod: string;
  group: 'AGENT' | 'OTHER';
  onboardingKind: DeviceOnboardingKind;
  supportStatus: DevicePlatformSupportStatus;
  formSchema: DeviceOnboardingFieldDescriptor[];
  handlerKey?: string;
  installCommandProfile?: 'WINDOWS_POWERSHELL_2';
  /** Linux 系列差异化标签，仅写入安装材料，不改变 Agent 执行能力。 */
  platformFamily?: 'red-hat' | 'debian-ubuntu' | 'kylin' | 'uos';
}

export interface CreateManagedDeviceOnboardingDto {
  gatewayId?: string;
  platformKey: string;
  pluginVersionId?: string;
  formValues?: Record<string, unknown>;
}
