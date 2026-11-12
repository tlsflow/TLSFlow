import { promises as dnsPromises, lookup as dnsLookup, type LookupAddress, type LookupAllOptions, type LookupOneOptions } from 'node:dns';
import type { LookupFunction } from 'node:net';

export interface NetworkHostEntry {
  hostname: string;
  address: string;
}

export interface NetworkSettingsSnapshot {
  hosts: readonly NetworkHostEntry[];
  dnsServers: readonly string[];
}

/** 中文说明：进程内共享解析器，配置更新后立即影响所有接入该解析器的出口客户端。 */
export class NetworkSettingsRegistry {
  private hosts = new Map<string, string>();
  private dnsServers: string[] = [];

  apply(snapshot: NetworkSettingsSnapshot): void {
    this.hosts = new Map(snapshot.hosts.map((entry) => [entry.hostname.toLowerCase(), entry.address]));
    this.dnsServers = [...snapshot.dnsServers];
  }

  lookup: LookupFunction = (hostname, options, callback) => {
    const address = this.hosts.get(hostname.toLowerCase());
    if (address) {
      const family = address.includes(':') ? 6 : 4;
      if (typeof options === 'object' && 'all' in options && options.all) {
        callback(null, [{ address, family }]);
      } else {
        callback(null, address, family);
      }
      return;
    }
    if (this.dnsServers.length === 0) {
      dnsLookup(hostname, options as LookupAllOptions | LookupOneOptions, callback);
      return;
    }
    void this.resolveWithConfiguredDns(hostname, options).then((addresses) => {
      if (typeof options === 'object' && 'all' in options && options.all) callback(null, addresses);
      else {
        const first = addresses[0];
        if (!first) callback(new Error(`DNS 未返回地址：${hostname}`), '', 4);
        else callback(null, first.address, first.family);
      }
    }).catch((error) => callback(error as Error, '', 4));
  };

  private async resolveWithConfiguredDns(hostname: string, options: number | LookupAllOptions | LookupOneOptions): Promise<LookupAddress[]> {
    const resolver = new dnsPromises.Resolver();
    resolver.setServers(this.dnsServers);
    const family = typeof options === 'object' && 'family' in options ? options.family : typeof options === 'number' ? options : 0;
    const records: LookupAddress[] = [];
    const queries: Promise<unknown>[] = [];
    if (family !== 6) queries.push(resolver.resolve4(hostname).then((items) => items.map((address) => ({ address, family: 4 as const }))));
    if (family !== 4) queries.push(resolver.resolve6(hostname).then((items) => items.map((address) => ({ address, family: 6 as const }))));
    const results = await Promise.allSettled(queries);
    for (const result of results) if (result.status === 'fulfilled') records.push(...result.value as LookupAddress[]);
    if (records.length === 0) throw new Error(`DNS 解析失败：${hostname}`);
    return records;
  }
}

export const networkSettingsRegistry = new NetworkSettingsRegistry();
