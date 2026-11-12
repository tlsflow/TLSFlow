export interface SystemNetworkHost {
  readonly hostname: string;
  readonly address: string;
}

export interface SystemNetworkSettings {
  readonly id: 'singleton';
  readonly hosts: readonly SystemNetworkHost[];
  readonly dnsServers: readonly string[];
  readonly version: number;
  readonly updatedBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
