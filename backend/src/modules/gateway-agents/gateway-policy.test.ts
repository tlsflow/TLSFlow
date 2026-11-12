import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { PgliteDatabase } from '../../database/pglite-database.js';
import { runMigrations } from '../../database/migration-runner.js';
import { AgentsApplicationService } from '../agents/application/agents.application-service.js';
import { PgAgentsRepository } from '../agents/repository/agents.repository.js';
import { PgGatewaysRepository } from '../gateways/repository/gateways.repository.js';
import { GatewaysApplicationService } from '../gateways/application/gateways.application-service.js';
import { gatewayPolicySnapshot, issueGatewayPolicy } from './gateway-policy.service.js';
import { isGatewayVersionSupported, listAgentProxyClients, resolveGatewayProxyHost } from './agent-gateway-proxy.js';
import { loadOrCreateGatewayRelayIdentity } from './gateway-relay.js';

// 使用真实绑定/回执 SQL，端点夹具模拟正式资产的修改和删除。
test('Gateway 版本门禁按 SemVer 数值段比较', () => {
 assert.equal(isGatewayVersionSupported('0.1.3'), true);
 assert.equal(isGatewayVersionSupported('0.1.10'), true);
 assert.equal(isGatewayVersionSupported('1.0.0'), true);
 assert.equal(isGatewayVersionSupported('0.1.2'), false);
 assert.equal(isGatewayVersionSupported('0.1.3foo'), false);
 assert.equal(isGatewayVersionSupported('invalid'), false);
});

test('Gateway 代理地址只接受 IP，不回退到主机名', () => {
 assert.equal(resolveGatewayProxyHost('10.255.0.41', 'http://tlsflow:18935'), '10.255.0.41');
 assert.equal(resolveGatewayProxyHost(undefined, 'http://10.255.0.74:18935'), '10.255.0.74');
 assert.equal(resolveGatewayProxyHost(undefined, 'http://tlsflow:18935'), undefined);
 assert.equal(resolveGatewayProxyHost(undefined, 'invalid-endpoint'), undefined);
});

test('Full Agent 注册和心跳会同步 Gateway 管理端点代理目标', async () => {
 const db = new PgliteDatabase('memory://');
 await runMigrations(db);
 try {
  await db.query(
   `insert into pg_agent_gateway_routes (tenant_id, agent_key, gateway_id, token_hash, upstream_targets, install_expires_at)
    values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
   ['tenant-proxy-target', 'jackson-home', 'gateway-1', 'token-hash', '[{"host":"control-plane.test","port":443}]', '2099-01-01T00:00:00.000Z'],
  );
  const agents = new AgentsApplicationService(
   new PgAgentsRepository(db),
   undefined,
   new PgGatewaysRepository(db),
  );
  const registered = await agents.register('tenant-proxy-target', {
   agentKey: 'jackson-home',
   hostname: 'jackson-home',
   machineId: 'machine-jackson-home',
   version: '0.1.48',
   osType: 'windows',
   ipAddress: '10.255.0.85',
   managementEndpoint: 'http://10.255.0.85:18930',
   gatewayId: 'gateway-1',
   gatewayProxyUrl: 'http://agent:secret@10.255.0.74:18935',
  }, 'register-jackson-home');
  let clients = await listAgentProxyClients(db, 'tenant-proxy-target', 'gateway-1');
  assert.deepEqual(clients[0]?.targets, [
   { host: 'control-plane.test', port: 443 },
   { host: '10.255.0.85', port: 18930, kind: 'agent_management' },
  ]);

  await agents.heartbeat('tenant-proxy-target', {
   agentId: registered.id,
   version: '0.1.48',
   managementEndpoint: 'http://10.255.0.86:18930',
   taskSummary: { running: 0, queued: 0 },
  }, 'heartbeat-jackson-home');
  clients = await listAgentProxyClients(db, 'tenant-proxy-target', 'gateway-1');
  assert.deepEqual(clients[0]?.targets, [
   { host: 'control-plane.test', port: 443 },
   { host: '10.255.0.86', port: 18930, kind: 'agent_management' },
  ]);
 } finally {
  await db.close();
 }
});

test('自动策略绑定、共享端点、切换、删除与签名回执闭环', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'gateway-policy-'));
 const old = process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR;
 process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR = dir;
 const db = new PgliteDatabase('memory://');
 try {
  await db.exec(await readFile(new URL('../../database/migrations/20260911120000_gateway_dynamic_policy.sql', import.meta.url), 'utf8'));
  const repo = new PgGatewaysRepository(db);
  const gateway = { id:'gw', tenantId:'t', agentId:'agent', zoneIds:['zone'], status:'online', version:'1', adapters:['relay.tcp'], capabilities:['gateway.relay.tcp'], currentLoad:0, maxConcurrentTasks:128, successRate:1 };
  repo.getGateway = async (tenant, id) => tenant === 't' && ['gw','gw2'].includes(id) ? { ...gateway, id } as any : undefined;
  repo.findGatewayByAgentId = async (tenant, agent) => agent === 'agent' ? repo.getGateway(tenant,'gw') : undefined;
  repo.listZones = async () => [{id:'zone', enabled:true, policy:{}}] as any;
  const endpoints = new Map([['a',{host:'10.1.0.1',port:443}],['b',{host:'10.1.0.1',port:443}],['c',{host:'10.1.0.2',port:8443}]]);
  repo.findTargetEndpoint = async (tenant, targetId) => tenant === 't' && endpoints.has(targetId) ? {tenantId:tenant,targetId,zoneId:'zone',...endpoints.get(targetId)!} : undefined;
  const service = new GatewaysApplicationService(repo);
  assert.equal((await service.policy('t','gw')).rules.length,0);
  repo.listTargetBindings = async (_tenant, gatewayId) => gatewayId === 'gw' ? [{targetId:'a'},{targetId:'b'},{targetId:'c'}] : [];
  let snapshot = await gatewayPolicySnapshot(repo,'t','gw');
  assert.equal(snapshot.rules.length,2);
  assert.deepEqual(snapshot.rules[0],{host:'10.1.0.1',port:443,sources:['a','b']});
  const nonce='a'.repeat(64);
  const signed=await issueGatewayPolicy(repo,'t','agent',nonce);
  const raw=Buffer.from(signed.payload,'base64');
  const identity=await loadOrCreateGatewayRelayIdentity(dir);
  assert.ok(verify(null,raw,createPublicKey(identity.privateKeyPem),Buffer.from(signed.signature,'hex')));
  assert.equal(JSON.parse(raw.toString()).nonce,nonce);
  assert.equal((await service.policy('t','gw')).status,'pending');
  await issueGatewayPolicy(repo,'t','agent',nonce,snapshot.version);
  assert.equal((await service.policy('t','gw')).status,'applied');
  endpoints.set('c',{host:'10.1.0.3',port:9443});
  assert.equal((await service.policy('t','gw')).rules[0].port,443);
  gateway.status='disabled';
  assert.equal((await service.policy('t','gw2')).rules.length,0);
 } finally {
  await db.close(); await rm(dir,{recursive:true,force:true});
  if(old===undefined) delete process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR; else process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR=old;
 }
});

test('真实资产端点、心跳身份与同机登记隔离', async () => {
 const { runMigrations } = await import('../../database/migration-runner.js');
 const { PgAssetsRepository } = await import('../assets/repository/assets.repository.js');
 const { createApp } = await import('../../app.module.js');
 const { configureTestAuth, testAuthHeaders } = await import('../../common/http/test-auth.js');
 const dir = await mkdtemp(join(tmpdir(), 'gateway-policy-api-'));
 const previousDir = process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR;
 const previousSecret = process.env.GCAC_SECRET_KEK;
 process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR = dir;
 process.env.GCAC_SECRET_KEK = '11'.repeat(32);
 const db = new PgliteDatabase('memory://');
 try {
  await runMigrations(db);
  const app = configureTestAuth(createApp({db, corePersistence:{mode:'memory'}}));
  const security = app.getResource<import('../security/security.controller.js').SecurityServices>('securityServices')!;
  await security.rbac.createPolicy({subjectType:'user',subjectId:'admin',effect:'allow',actions:['*'],resourceTypes:['*'],scope:{tenantId:'*'}});
  const agents = app.getResource<import('../agents/application/agents.application-service.js').AgentsApplicationService>('agentsService')!;
  const token = await agents.createEnrollmentToken('00000000-0000-4000-8000-000000000123',{createdBy:'test',allowedRoles:['gateway'],allowedZones:['default'],maxUses:1,ttlSeconds:1800},'test');
  const full = await agents.register('00000000-0000-4000-8000-000000000123',{agentKey:'full',hostname:'shared',machineId:'same-machine',version:'1',osType:'linux',role:'full_agent'},'test');
  const registered = await agents.register('00000000-0000-4000-8000-000000000123',{agentKey:'gateway',hostname:'shared',ipAddress:'10.255.0.90',machineId:'same-machine',version:'0.1.1',osType:'linux',role:'gateway',zone:'default',zoneIds:['default'],adapters:['relay.tcp'],capabilities:['gateway.relay.tcp'],enrollmentToken:token.token},'test');
  assert.notEqual(registered.id,full.id);
  const assetRepo = new PgAssetsRepository(db);
  const asset = await assetRepo.createServiceAsset('00000000-0000-4000-8000-000000000123',{address:'10.1.2.3',port:443,protocol:'HTTPS',discoverySource:'MANUAL'});
  const headers=testAuthHeaders('admin','00000000-0000-4000-8000-000000000123');
  await db.query(`update pg_service_assets set metadata=jsonb_build_object('gatewayId',$1::text) where id=$2::text`, [registered.id, asset.id]);
  const nonce='c'.repeat(64);
  const response=await app.inject({method:'POST',path:'/api/v1/agents/heartbeat',headers:{'x-agent-token':token.token},body:{agentId:registered.id,version:'0.1.1',gatewayPolicyNonce:nonce}});
  assert.equal(response.statusCode,200,JSON.stringify(response.body));
  const policy=JSON.parse(Buffer.from((response.body as any).relayPolicy.payload,'base64').toString());
  assert.deepEqual(policy.rules.map((rule: any)=>[rule.host,rule.port]),[['10.1.2.3',443]]);
  const forged=await app.inject({method:'POST',path:'/api/v1/agents/heartbeat',headers:{'x-agent-token':token.token},body:{agentId:full.id,version:'1',gatewayPolicyNonce:nonce}});
  assert.equal(forged.statusCode,403);
  await assetRepo.updateServiceAsset('00000000-0000-4000-8000-000000000123',asset.id,{address:'10.1.2.4',port:8443});
  const service=app.getResource<GatewaysApplicationService>('gatewaysService')!;
  assert.deepEqual((await service.policy('00000000-0000-4000-8000-000000000123',registered.id)).rules.map(rule=>[rule.host,rule.port]),[['10.1.2.4',8443]]);
  await assetRepo.updateServiceAsset('00000000-0000-4000-8000-000000000123',asset.id,{status:'DISABLED'});
  assert.equal((await service.policy('00000000-0000-4000-8000-000000000123',registered.id)).rules.length,0);
  const gatewayList = await app.inject({ method:'GET', path:'/api/v1/gateways', headers });
  assert.equal(gatewayList.statusCode, 200);
  const gatewayItem = (gatewayList.body as any).items.find((item: any) => item.agentId === registered.id);
  assert.equal(gatewayItem.hostname, 'shared');
  assert.equal(gatewayItem.ipAddress, '10.255.0.90');
  assert.equal(gatewayItem.version, '0.1.1');
  assert.ok(gatewayItem.zoneNames.length > 0);
  // 与 Full Agent 共用安装会话和一次性脚本机制，但安装档案必须保持独立。
  for (const platform of ['linux_go', 'windows_go'] as const) {
    const session = await agents.createAgentInstallSession('00000000-0000-4000-8000-000000000123', { platform, role:'gateway', zone:'default' }, 'install-test', 'https://example.test');
    assert.equal(session.serviceName,'gcac-gateway-agent');
    assert.equal(session.managementPort,18935);
    assert.ok(session.installRoot?.toLowerCase().endsWith('gateway'));
    assert.match(session.installCommand, platform === 'linux_go' ? /curl/ : /powershell|HttpWebRequest|Invoke-WebRequest|IWR|irm/i);
    const url = new URL(session.bootstrapUrl);
    const script = await app.inject({method:'GET',path: platform === 'windows_go' ? `${url.pathname}${url.search}&payload=1` : url.pathname+url.search});
    assert.equal(script.statusCode,200);
    assert.match(String(script.body), /gcac-gateway-agent/);
    assert.match(String(script.body), /managed/);
    if(platform==='windows_go') assert.match(String(script.body), /\$serviceRunVerb = "service run"/);
    else {
      const { spawnSync } = await import('node:child_process');
      assert.equal(spawnSync('bash', ['-n'], { input: String(script.body) }).status, 0);
      assert.doesNotMatch(String(script.body), /\bnode\b|\bpython[0-9]*\b|\bjq\b/);
      // 仅执行配置阶段，使用不含 Node/Python/jq 的 PATH；不下载或注册真实服务。
      const shellDir = await mkdtemp(join(tmpdir(), 'gateway-shell-'));
      try {
        for (const command of ['mktemp', 'cat', 'rm']) {
          const location = spawnSync('/bin/sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim();
          await symlink(location, join(shellDir, command));
        }
        const configStage = String(script.body).split('BUNDLE_URL=')[0]
          .replace(/if \[\[ "\$\{EUID.*?\nfi\n/s, '');
        const executed = spawnSync('/bin/bash', [], {
          input: configStage + '\ncat "$WORKDIR/manifest.json"\n',
          env: { PATH: shellDir }, encoding: 'utf8',
        });
        assert.equal(executed.status, 0, executed.stderr);
        const config = JSON.parse(executed.stdout);
        assert.equal(config.schemaVersion, 'gcac.gateway-agent.v1');
        assert.equal(config.relayPolicyMode, 'managed');
        assert.equal(config.managementPort, 18935);
        assert.equal(config.relayPort, 18934);
        assert.equal(config.paths.linux.configPath, '/etc/gcac/gateway/agent.config.json');
        assert.ok(config.enrollmentToken);
        assert.ok(config.relayClientPublicKeys.length);
      } finally {
        await rm(shellDir, { recursive: true, force: true });
      }
    }
    const reused = await app.inject({method:'GET',path:url.pathname+url.search});
    assert.notEqual(reused.statusCode,200);
    await assert.rejects(agents.createAgentInstallSession('00000000-0000-4000-8000-000000000123', { platform,role:'gateway',serviceName:'gcac-linux-agent' }, 'bad-install', 'https://example.test'));
  }

 } finally {
  await db.close(); await rm(dir,{recursive:true,force:true});
  if(previousDir===undefined) delete process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR; else process.env.GCAC_GATEWAY_RELAY_IDENTITY_DIR=previousDir;
  if(previousSecret===undefined) delete process.env.GCAC_SECRET_KEK; else process.env.GCAC_SECRET_KEK=previousSecret;
 }
});
