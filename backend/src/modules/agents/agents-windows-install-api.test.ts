import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { describe, it } from 'node:test';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../app.module.js';
import { configureTestAuth, testAuthHeaders } from '../../common/http/test-auth.js';
import { PgliteDatabase } from '../../database/pglite-database.js';
import { runMigrations } from '../../database/migration-runner.js';

describe('Agent 一键安装会话', () => {
  it('Windows Go 安装会话返回一条短期一次性 PowerShell 安装命令', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/windows-go',
      headers: requestHeaders('tenant_windows_go_install_session', 'req_windows_go_install_session', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
      body: { zone: 'default' },
    });

    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse;
    assert.equal(body.platform, 'windows_go_service');
    assert.match(body.bootstrapUrl, /^http:\/\/10\.255\.0\.85:5172\/agent-install\.ps1\?token=/);
    assert.match(body.installCommand, /HttpWebRequest/);
    assert.match(body.installCommand, /Install failed/);

    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    assert.match(token, /^\d{8}$/);
    const bootstrap = await app.inject({
      method: 'GET',
      path: `/agent-install.ps1?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_windows_go_install_session', 'req_windows_go_bootstrap', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    const launcher = String(bootstrap.body);
    assert.ok(launcher.length < 10_000, `短入口不应内嵌二进制，实际 ${launcher.length} 字节`);
    assert.match(launcher, /Download-GcacPayload -Uri \$payloadUrl -OutFile \$payloadPath/);
    assert.match(launcher, /Invoke-Expression \$payload/);
    assert.doesNotMatch(launcher, /& \$payloadPath/);
    const payload = await app.inject({
      method: 'GET',
      path: `/agent-install.ps1?token=${encodeURIComponent(token)}&payload=1`,
      headers: requestHeaders('tenant_windows_go_install_session', 'req_windows_go_payload', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
    });
    assert.equal(payload.statusCode, 200, JSON.stringify(payload.body));
    const script = String(payload.body);
    assert.notEqual(script.charCodeAt(0), 0xFEFF, 'Windows bootstrap 通过 irm | iex 执行，不能包含 UTF-8 BOM');
    assert.match(script, /gcac-agent\.exe/);
    assert.match(script, /register-once/);
    assert.match(script, /Agent registration or initial capability report failed/);
    assert.match(script, /function Remove-GoAgentService/);
    assert.match(script, /Existing Go Agent installation metadata is invalid/);
    assert.match(script, /Get-CimInstance -ClassName Win32_Service/);
    assert.match(script, /servicesUsingAgentBinary/);
    assert.match(script, /\[char\]34/);
    assert.match(script, /Go Agent service deletion timed out/);
    assert.match(script, /Agent log tail/);
    assert.match(script, /Get-NetFirewallRule -ErrorAction SilentlyContinue/);
    assert.match(script, /GCAC Go Full Agent Management TCP \$Port/);
    assert.doesNotMatch(script, /advfirewall firewall delete rule name=all \$programArgument/);
    assert.match(script, /no rules match\|没有规则匹配\|找不到规则/);
    assert.match(script, /GCAC Go Full Agent Management TCP 18930/);
    assert.match(script, /GCAC Agent Direct Control \(\*\)/);
    assert.match(script, /authorizationMaterialPath/);
    assert.match(script, /authorizationTrustKeySet/);
    assert.match(script, /agent-trust-material\.json/);
    assert.match(script, /taskPollIntervalSeconds = 5/);
    assert.match(script, /Go Agent policy directory ACL configuration failed/);
    assert.match(script, /S-1-5-18/);
    assert.match(script, /\$pluginSource = Join-Path \$root "plugins\/windows-runtime-discovery\.exe"/);
    assert.match(script, /Windows Agent-side discovery plugin is missing from the bootstrap bundle/);
    assert.match(script, /\$pluginTarget = Join-Path \$manifest\.installRoot "plugins\/windows-runtime-discovery\.exe"/);
    assert.match(script, /Copy-Item -LiteralPath \$pluginSource -Destination \$pluginTarget -Force/);
    assert.ok(script.indexOf('Windows Agent-side discovery plugin is missing from the bootstrap bundle') < script.indexOf('foreach ($serviceName in $serviceNames) { Remove-GoAgentService'));
    assert.ok(script.indexOf('Copy-Item -LiteralPath $agentSource -Destination $agentTarget -Force') < script.indexOf('Copy-Item -LiteralPath $pluginSource -Destination $pluginTarget -Force'));
    assert.ok(script.indexOf('Copy-Item -LiteralPath $pluginSource -Destination $pluginTarget -Force') < script.indexOf('register-once'));
    assert.ok(script.indexOf('Remove-GoAgentLegacyFirewallRules') < script.indexOf('Configure-GoAgentFirewall -ProgramPath $agentTarget -Port 18930'));
    assert.ok(script.indexOf('foreach ($serviceName in $serviceNames) { Remove-GoAgentService') < script.indexOf('Copy-Item -LiteralPath $agentSource -Destination $agentTarget -Force'));
    assert.doesNotMatch(script, /GCAC\.WindowsCompatibilityAgent\.exe/);
    assertWindowsGoBootstrapUsesLatestAmd64Artifact(readWindowsBootstrapManifest(script));
  });

  it('选择 Gateway 时仍返回原始短安装命令，并由 token 对应会话注入代理配置', async () => {
    const app = await createTestApp();
    const tenantId = 'tenant_windows_go_gateway_short_command';
    const agents = app.getResource<import('./application/agents.application-service.js').AgentsApplicationService>('agentsService')!;
    const enrollment = await agents.createEnrollmentToken(tenantId, {
      allowedRoles: ['gateway'], allowedZones: ['default'], maxUses: 1, ttlSeconds: 1800, createdBy: 'test',
    }, 'req_gateway_enrollment');
    const gateway = await agents.register(tenantId, {
      agentKey: 'gateway-short-command', hostname: 'tlsflow', ipAddress: '10.255.0.74', managementEndpoint: 'http://10.255.0.74:18935',
      machineId: 'gateway-short-command-machine', version: '0.1.3', osType: 'linux', role: 'gateway',
      zone: 'default', zoneIds: ['default'], adapters: ['relay.tcp'], capabilities: ['gateway.relay.tcp'],
      enrollmentToken: enrollment.token,
    }, 'req_gateway_register');
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/windows-go',
      headers: requestHeaders(tenantId, 'req_gateway_install_session', { origin: 'http://10.255.0.85:5172' }),
      body: { zone: 'default', gatewayId: gateway.id },
    });
    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse & { gatewayId?: string };
    assert.equal(body.gatewayId, gateway.id);
    assert.match(body.installCommand, /HttpWebRequest/);
    assert.doesNotMatch(body.installCommand, /WebProxy|NetworkCredential|--proxy/);

    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    const bootstrap = await app.inject({
      method: 'GET', path: `/agent-install.ps1?token=${encodeURIComponent(token)}&payload=1`,
      headers: requestHeaders(tenantId, 'req_gateway_bootstrap', { origin: 'http://10.255.0.85:5172' }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    const manifest = readWindowsBootstrapManifest(String(bootstrap.body));
    assert.equal(manifest.gatewayId, gateway.id);
    assert.match(String(manifest.gatewayProxyUrl), /^http:\/\/agent:[^@]+@10\.255\.0\.74:18935\//);
    assert.match(String(bootstrap.body), /gatewayProxyUrl = if \(\$null -eq \$manifest\.gatewayProxyUrl\)/);
    assert.match(String(bootstrap.body), /GCAC Gateway proxy configured/);
  });

  it('Windows Go bootstrap 将安装固定的授权 KeySet 写入 manifest', async () => {
    const authorityDirectory = mkdtempSync(join(tmpdir(), 'gcac-windows-go-authority-'));
    const previous = process.env.GCAC_LOCAL_AGENT_AUTHORITY_DIR;
    const previousUpgradeKeys = process.env.GCAC_AGENT_UPGRADE_TRUST_KEYS_JSON;
    const previousReleaseKeys = process.env.GCAC_AGENT_RELEASE_TRUST_KEYS_JSON;
    process.env.GCAC_LOCAL_AGENT_AUTHORITY_DIR = authorityDirectory;
    process.env.GCAC_AGENT_UPGRADE_TRUST_KEYS_JSON = JSON.stringify({
      'upgrade-authority-v1': Buffer.alloc(32, 7).toString('base64'),
    });
    process.env.GCAC_AGENT_RELEASE_TRUST_KEYS_JSON = JSON.stringify({
      'gcac-agent-release-v1': Buffer.alloc(32, 8).toString('base64'),
    });
    try {
      const app = await createTestApp();
      const session = await app.inject({
        method: 'POST',
        path: '/api/v1/agents/install-sessions/windows-go',
        headers: requestHeaders('tenant_windows_go_trust_manifest', 'req_windows_go_trust_manifest', {
          host: '127.0.0.1:3003',
          origin: 'http://10.255.0.85:5172',
        }),
        body: { zone: 'default' },
      });
      assert.equal(session.statusCode, 201, JSON.stringify(session.body));
      const token = new URL((session.body as InstallSessionResponse).bootstrapUrl).searchParams.get('token');
      assert.ok(token);
      const bootstrap = await app.inject({
        method: 'GET',
        path: `/agent-install.ps1?token=${encodeURIComponent(token)}&payload=1`,
        headers: requestHeaders('tenant_windows_go_trust_manifest', 'req_windows_go_trust_manifest_bootstrap', {
          host: '127.0.0.1:3003',
          origin: 'http://10.255.0.85:5172',
        }),
      });
      assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
      const manifest = readWindowsBootstrapManifest(String(bootstrap.body));
      const keySet = manifest.authorizationTrustKeySet;
      assert.ok(keySet && typeof keySet === 'object' && !Array.isArray(keySet));
      assert.ok(Object.values(keySet).some((value) => typeof value === 'string' && value.length > 0));
      assert.deepEqual(manifest.upgradeTrustKeySet, {
        'upgrade-authority-v1': Buffer.alloc(32, 7).toString('base64'),
      });
      assert.deepEqual(manifest.releaseTrustKeySet, {
        'gcac-agent-release-v1': Buffer.alloc(32, 8).toString('base64'),
      });
    } finally {
      if (previous === undefined) delete process.env.GCAC_LOCAL_AGENT_AUTHORITY_DIR;
      else process.env.GCAC_LOCAL_AGENT_AUTHORITY_DIR = previous;
      if (previousUpgradeKeys === undefined) delete process.env.GCAC_AGENT_UPGRADE_TRUST_KEYS_JSON;
      else process.env.GCAC_AGENT_UPGRADE_TRUST_KEYS_JSON = previousUpgradeKeys;
      if (previousReleaseKeys === undefined) delete process.env.GCAC_AGENT_RELEASE_TRUST_KEYS_JSON;
      else process.env.GCAC_AGENT_RELEASE_TRUST_KEYS_JSON = previousReleaseKeys;
      rmSync(authorityDirectory, { recursive: true, force: true });
    }
  });

  it('Windows Compatibility 安装会话返回专用 bootstrap，不调用 Go Agent register-once', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/windows-compatibility',
      headers: requestHeaders('tenant_windows_compat_install_session', 'req_windows_compat_install_session', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
      body: { zone: 'default' },
    });

    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse;
    assert.equal(body.platform, 'windows_compatibility_service');
    assert.equal(body.serviceName, 'GCACWindowsCompatibilityAgent');
    assert.match(body.bootstrapUrl, /^http:\/\/10\.255\.0\.85:5172\/agent-install\.ps1\?token=/);
    assert.match(body.installCommand, /HttpWebRequest/);

    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    assert.match(token, /^\d{8}$/);
    const bootstrap = await app.inject({
      method: 'GET',
      path: `/api/v1/agents/install/windows-compatibility/bootstrap.ps1?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_windows_compat_install_session', 'req_windows_compat_bootstrap', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    const script = String(bootstrap.body);
    assert.notEqual(script.charCodeAt(0), 0xFEFF, 'Windows Compatibility bootstrap 通过 irm | iex 执行，不能包含 UTF-8 BOM');
    assert.match(script, /GCAC\.WindowsCompatibilityAgent\.exe/);
    assert.doesNotMatch(script, /GCAC\.WindowsCompatibilityAgent\.exe\.config/);
    assert.match(script, /plugins\/windows-runtime-discovery\.exe/);
    assert.match(script, /web-iis\/web-iis-agent-side-plugin\.exe/);
    assert.match(script, /gcac-agent-updater\.exe/);
    assert.match(script, /GCACWindowsCompatibilityAgent/);
    assert.match(script, /compatibility-agent\.go\.windows\.config\.v1/);
    assert.match(script, /GCAC Windows Compatibility Go Agent bootstrap completed/);
    assert.match(script, /GCAC Windows Compatibility Agent Management TCP 18932/);
    assert.match(script, /advfirewall firewall delete rule name="GCAC Windows Compatibility Agent Management TCP 18932" 2>\$null/);
    assert.doesNotMatch(script, /-notmatch.*没有规则匹配|Compatibility Agent firewall rule cleanup failed/);
    assert.doesNotMatch(script, /JavaScriptSerializer/);
    assert.doesNotMatch(script, /ConvertFrom-Json|ConvertTo-Json/);
    assert.doesNotMatch(script, /\$manifest\.(?:tenantId|agentKey|enrollmentToken|controlPlaneUrl|artifacts|startAfterInstall)/);
    assert.doesNotMatch(script, /\$manifest\.artifacts|\$artifact\.content/);
    assert.match(script, /Write-Host/);
    assert.match(script, /ConvertTo-CompatibilityJsonString/);
    assert.doesNotMatch(script, /register-once/);
    assert.doesNotMatch(script, /full-agent\.go\.windows\.config\.v1/);
    assertWindowsCompatibilityBootstrapUsesGoArtifacts(script);
  });

  it('Windows AD CS 安装会话使用独立平台、角色、目录、服务、端口和制品', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/windows-adcs',
      headers: requestHeaders('tenant_windows_adcs_install_session', 'req_windows_adcs_install_session', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
      body: { zone: 'default', role: 'adcs_agent' },
    });
    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse;
    assert.equal(body.platform, 'windows_adcs_service');
    assert.equal(body.role, 'adcs_agent');
    assert.equal(body.agentVersion, '0.1.27');
    assert.equal(body.serviceName, 'GCACWindowsAdcsAgent');
    assert.equal(body.installRoot, 'C:\\Program Files\\GCAC\\WindowsAdcsAgent');
    assert.equal(body.configDir, 'C:\\ProgramData\\GCAC\\WindowsAdcsAgent\\config');
    assert.equal(body.dataDir, 'C:\\ProgramData\\GCAC\\WindowsAdcsAgent\\data');
    assert.equal(body.logDir, 'C:\\ProgramData\\GCAC\\WindowsAdcsAgent\\logs');
    assert.equal(body.managementPort, 18933);
    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    const bootstrap = await app.inject({
      method: 'GET',
      path: `/api/v1/agents/install/windows-adcs/bootstrap.ps1?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_windows_adcs_install_session', 'req_windows_adcs_bootstrap', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    const script = String(bootstrap.body);
    assert.notEqual(script.charCodeAt(0), 0xFEFF, 'AD CS bootstrap 通过 irm | iex 执行，不能包含 UTF-8 BOM');
    assert.match(script, /"controlPlaneUrl":\s*"http:\/\/10\.255\.0\.85:5172"/u, 'Agent 配置必须沿用公开前端代理入口');
    assert.match(script, /^\[Console\]::OutputEncoding/m);
    assert.match(script, /gcac-adcs-agent\.exe/);
    assert.match(script, /GCACWindowsAdcsAgent/);
    assert.match(script, /GCAC Windows AD CS Agent v\{0\}/);
    assert.match(script, /18933/);
    assert.ok(script.indexOf('Stop-Service -Name ([string]$manifest.serviceName)') < script.indexOf('Copy-Item -LiteralPath (Join-Path $root "gcac-adcs-agent.exe")'), 'AD CS bootstrap 必须先停服务再替换 exe');
    assert.ok(script.indexOf('Copy-Item -LiteralPath (Join-Path $root "gcac-adcs-agent.exe")') < script.indexOf('Start-Service -Name ([string]$manifest.serviceName)'), 'AD CS bootstrap 必须替换 exe 后再启动服务');
    assert.match(script, /register-once --config=\$configPath/);
    assert.ok(script.indexOf('if ($manifest.startAfterInstall) { & $agentTarget register-once --config=$configPath') < script.lastIndexOf('New-Service -Name'), 'AD CS bootstrap 必须在创建服务前确认控制面注册成功');
    for (const forbidden of ['windows-go-full-agent', 'GCACWindowsCompatibilityAgent', 'FullAgentGo', 'WindowsCompatibilityAgent', '18930', '18932']) assert.ok(!script.includes(forbidden), `AD CS bootstrap 包含禁止内容: ${forbidden}`);
    const manifest = readWindowsBootstrapManifest(script);
    assert.equal(manifest.platform, 'windows_adcs_service');
    assert.equal(manifest.role, 'adcs_agent');
    assert.equal(manifest.managementPort, 18933);
    const artifacts = manifest.artifacts as Array<Record<string, unknown>>;
    assert.deepEqual(artifacts.map((item) => item.path), ['config/agent.config.template.json', 'gcac-adcs-agent.exe', 'install-service.ps1', 'service-control.ps1', 'uninstall-service.ps1']);
  });

  it('Windows AD CS 安装会话拒绝覆盖固定服务和目录', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/windows-adcs',
      headers: requestHeaders('tenant_windows_adcs_fixed_profile', 'req_windows_adcs_fixed_profile', { host: '127.0.0.1:3003' }),
      body: { role: 'adcs_agent', serviceName: 'GCACOtherAgent', installRoot: 'C:\\Program Files\\GCAC\\OtherAgent' },
    });
    assert.equal(response.statusCode, 400, JSON.stringify(response.body));
    assert.match(JSON.stringify(response.body), /固定隔离值/u);
  });

  it('Linux 安装会话返回一条短期一次性安装命令', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/linux-go',
      headers: requestHeaders('tenant_linux_install_session', 'req_linux_install_session', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
      body: { zone: 'default' },
    });

    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse;
    assert.equal(body.platform, 'linux_go_systemd');
    assert.match(body.bootstrapUrl, /^http:\/\/10\.255\.0\.85:5172\/agent-install\?token=/);
    assert.match(body.installCommand, /^curl --noproxy '\*' -fsSL 'http:\/\/10\.255\.0\.85:5172\/agent-install\?token=.*' \| sudo bash$/);
    assert.equal(body.bundleUrl, 'http://10.255.0.85:5172/api/v1/agents/install/linux/bundle.tar.gz');
    assert.doesNotMatch(JSON.stringify(body), /enroll_[^.]+\.secret_/);

    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    assert.match(token, /^\d{8}$/);
    const ttlMs = new Date(body.expiresAt).getTime() - Date.now();
    assert.ok(ttlMs > 9 * 60 * 1000 && ttlMs <= 10 * 60 * 1000 + 10_000);

    const bootstrap = await app.inject({
      method: 'GET',
      path: `/agent-install?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_linux_install_session', 'req_linux_bootstrap', {
        host: '127.0.0.1:3003',
        origin: 'http://10.255.0.85:5172',
      }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    assert.equal(bootstrap.headers['content-type'], 'text/x-shellscript; charset=utf-8');
    const script = String(bootstrap.body);
    assert.match(script, /GCAC_SKIP_RELEASE_SIGNATURE_VERIFY=bootstrap-fixed-bundle/);
    assert.match(script, /agent\.config\.json/);
    assert.match(script, /bundle\.tar\.gz/);
    assert.match(script, /enrollmentToken/);
    assert.doesNotMatch(script, /EXISTING_AGENT_KEY/);
    assert.match(script, /cat <<'JSON' > "\$WORKDIR\/manifest\.json"/);
    assert.doesNotMatch(script, /\bnode\b/);
    assert.doesNotMatch(script, /manifest\?token=/);

    const secondBootstrap = await app.inject({
      method: 'GET',
      path: `/agent-install?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_linux_install_session', 'req_linux_bootstrap_second'),
    });
    assert.equal(secondBootstrap.statusCode, 403);
  });

  it('Linux 平台系列只增加可识别元数据，不改变安装管道', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-sessions/linux-go',
      headers: requestHeaders('tenant_linux_platform_family', 'req_linux_platform_family', { host: '127.0.0.1:3003' }),
      body: { platformFamily: 'kylin' },
    });

    assert.equal(response.statusCode, 201, JSON.stringify(response.body));
    const body = response.body as InstallSessionResponse;
    assert.equal(body.platformFamily, 'kylin');
    assert.match(body.installCommand, /^curl --noproxy '\*' -fsSL 'http:\/\/127\.0\.0\.1:3003\/agent-install\?token=.*' \| sudo bash # os=kylin$/);
    const token = new URL(body.bootstrapUrl).searchParams.get('token');
    assert.ok(token);
    const bootstrap = await app.inject({
      method: 'GET',
      path: `/agent-install?token=${encodeURIComponent(token)}`,
      headers: requestHeaders('tenant_linux_platform_family', 'req_linux_platform_family_bootstrap', { host: '127.0.0.1:3003' }),
    });
    assert.equal(bootstrap.statusCode, 200, JSON.stringify(bootstrap.body));
    assert.match(String(bootstrap.body), /platformFamily/);
    assert.match(String(bootstrap.body), /"platformFamily": "kylin"/u);
  });

  it('环境变量公共基地址优先于 Host、Origin 和转发头', async () => {
    const previous = process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL;
    process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL = 'https://gcac.public.example';
    try {
      const app = await createTestApp();
      const response = await app.inject({
        method: 'POST',
        path: '/api/v1/agents/install-sessions/linux-go',
        headers: requestHeaders('tenant_install_base_env', 'req_install_base_env', {
          host: 'attacker.invalid',
          origin: 'https://attacker.invalid',
          'x-forwarded-host': 'attacker.invalid',
          'x-forwarded-proto': 'https',
          'x-public-base-url': 'https://attacker.invalid',
        }),
        body: { zone: 'default' },
      });

      assert.equal(response.statusCode, 201, JSON.stringify(response.body));
      const body = response.body as InstallSessionResponse;
      assert.match(body.installCommand, /https:\/\/gcac\.public\.example\/agent-install\?token=/);
      assert.doesNotMatch(body.installCommand, /attacker\.invalid/);
      assert.equal(body.bundleUrl, 'https://gcac.public.example/api/v1/agents/install/linux/bundle.tar.gz');
    } finally {
      if (previous === undefined) {
        delete process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL;
      } else {
        process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL = previous;
      }
    }
  });

  it('统一公共基地址未配置专用安装地址时仍用于生成安装命令', async () => {
    const previousInstallBase = process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL;
    const previousPublicBase = process.env.GCAC_PUBLIC_BASE_URL;
    delete process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL;
    process.env.GCAC_PUBLIC_BASE_URL = 'https://gcac.control.example';
    try {
      const app = await createTestApp();
      const response = await app.inject({
        method: 'POST',
        path: '/api/v1/agents/install-sessions/linux-go',
        headers: requestHeaders('tenant_install_public_base', 'req_install_public_base', {
          host: 'attacker.invalid',
          origin: 'https://attacker.invalid',
          'x-forwarded-host': 'attacker.invalid',
          'x-forwarded-proto': 'https',
        }),
        body: { zone: 'default' },
      });

      assert.equal(response.statusCode, 201, JSON.stringify(response.body));
      const body = response.body as InstallSessionResponse;
      assert.match(body.installCommand, /https:\/\/gcac\.control\.example\/agent-install\?token=/);
      assert.doesNotMatch(body.installCommand, /attacker\.invalid/);
    } finally {
      if (previousInstallBase === undefined) delete process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL;
      else process.env.GCAC_AGENT_INSTALL_PUBLIC_BASE_URL = previousInstallBase;
      if (previousPublicBase === undefined) delete process.env.GCAC_PUBLIC_BASE_URL;
      else process.env.GCAC_PUBLIC_BASE_URL = previousPublicBase;
    }
  });

  it('安装材料接口仍不接受地址字段或查询参数', async () => {
    const app = await createTestApp();
    const query = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-materials?baseUrl=https%3A%2F%2Fattacker.invalid',
      headers: requestHeaders('tenant_install_query_rejected', 'req_install_query_rejected'),
      body: { platform: 'windows_go' },
    });
    assert.ok(query.statusCode >= 400 && query.statusCode < 500);

    const unknownField = await app.inject({
      method: 'POST',
      path: '/api/v1/agents/install-materials',
      headers: requestHeaders('tenant_install_body_rejected', 'req_install_body_rejected'),
      body: { platform: 'windows_go', baseUrl: 'https://attacker.invalid' },
    });
    assert.ok(unknownField.statusCode >= 400 && unknownField.statusCode < 500);
  });

  it('Linux bundle 下载入口返回固定安装包', async () => {
    const app = await createTestApp();
    const response = await app.inject({
      method: 'GET',
      path: '/api/v1/agents/install/linux/bundle.tar.gz',
      headers: requestHeaders('tenant_linux_bundle', 'req_linux_bundle'),
    });
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(response.headers['content-type'], 'application/gzip');
    assert.ok(Buffer.isBuffer(response.body));
    assert.ok((response.body as Buffer).length > 1024);
  });
});

interface InstallSessionResponse {
  platform: 'windows_go_service' | 'windows_compatibility_service' | 'windows_adcs_service' | 'linux_go_systemd';
  platformFamily?: 'red-hat' | 'debian-ubuntu' | 'kylin' | 'uos';
  expiresAt: string;
  bootstrapUrl: string;
  installCommand: string;
  serviceName: string;
  role: string;
  installRoot: string;
  configDir: string;
  dataDir: string;
  logDir: string;
  managementPort: number;
  agentVersion?: string;
  bundleUrl?: string;
}

function readWindowsBootstrapManifest(script: string): Record<string, unknown> {
  const matched = script.match(/\$manifest = @'\r?\n([\s\S]*?)\r?\n'@ \| ConvertFrom-Json/);
  assert.ok(matched?.[1], 'Windows bootstrap 必须包含 JSON manifest');
  return JSON.parse(matched[1]) as Record<string, unknown>;
}

function assertWindowsGoBootstrapUsesLatestAmd64Artifact(manifest: Record<string, unknown>): void {
  const artifacts = manifest.artifacts;
  assert.ok(Array.isArray(artifacts), 'Windows bootstrap 必须包含安装文件');
  const agentArtifact = artifacts.find((artifact): artifact is Record<string, unknown> => {
    return Boolean(artifact) && typeof artifact === 'object' && (artifact as Record<string, unknown>).path === 'gcac-agent.exe';
  });
  assert.ok(agentArtifact, 'Windows bootstrap 缺少 Go Agent 可执行文件');
  assert.equal(agentArtifact.encoding, 'base64');
  assert.equal(typeof agentArtifact.content, 'string');

  const expectedPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../agents/windows-go-full-agent/dist/gcac-agent.windows-amd64.exe');
  const expectedHash = createHash('sha256').update(readFileSync(expectedPath)).digest('hex');
  const actualHash = createHash('sha256')
    .update(Buffer.from(agentArtifact.content as string, 'base64'))
    .digest('hex');
  assert.equal(actualHash, expectedHash, 'Windows bootstrap 必须分发当前 amd64 发布物');

  const runtimeDiscoveryArtifact = artifacts.find((artifact): artifact is Record<string, unknown> => {
    return Boolean(artifact) && typeof artifact === 'object' && (artifact as Record<string, unknown>).path === 'plugins/windows-runtime-discovery.exe';
  });
  assert.ok(runtimeDiscoveryArtifact, 'Windows bootstrap 缺少 runtime discovery Agent-side Plugin');
  assert.equal(runtimeDiscoveryArtifact.encoding, 'base64');
  assert.equal(typeof runtimeDiscoveryArtifact.content, 'string');

  const pluginExpectedPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../agents/windows-go-full-agent/dist/plugins/windows-runtime-discovery.windows-amd64.exe');
  const pluginExpectedHash = createHash('sha256').update(readFileSync(pluginExpectedPath)).digest('hex');
  const pluginActualHash = createHash('sha256')
    .update(Buffer.from(runtimeDiscoveryArtifact.content as string, 'base64'))
    .digest('hex');
  assert.equal(pluginActualHash, pluginExpectedHash, 'Windows bootstrap 必须分发当前 amd64 runtime discovery Plugin');

  const updaterArtifact = artifacts.find((artifact): artifact is Record<string, unknown> => {
    return Boolean(artifact) && typeof artifact === 'object' && (artifact as Record<string, unknown>).path === 'gcac-agent-updater.exe';
  });
  assert.ok(updaterArtifact, 'Windows bootstrap 缺少 Go Agent 升级器');
  assert.equal(updaterArtifact.encoding, 'base64');
  assert.equal(typeof updaterArtifact.content, 'string');

  const updaterExpectedPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../agents/windows-go-full-agent/dist/gcac-agent-updater.windows-amd64.exe');
  const updaterExpectedHash = createHash('sha256').update(readFileSync(updaterExpectedPath)).digest('hex');
  const updaterActualHash = createHash('sha256')
    .update(Buffer.from(updaterArtifact.content as string, 'base64'))
    .digest('hex');
  assert.equal(updaterActualHash, updaterExpectedHash, 'Windows bootstrap 必须分发当前 amd64 升级器');
}

function assertWindowsCompatibilityBootstrapUsesGoArtifacts(script: string): void {
  const artifacts = new Map<string, string>();
  const lines = script.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const pathMatch = /^\$artifactPath = Join-Path \$root '([^']+)'$/u.exec(lines[index] ?? '');
    if (!pathMatch) continue;
    const encodedLine = lines[index + 2] ?? '';
    const marker = "FromBase64String('";
    const encodedStart = encodedLine.indexOf(marker);
    const encodedEnd = encodedStart < 0 ? -1 : encodedLine.indexOf("')", encodedStart + marker.length);
    assert.ok(encodedStart >= 0 && encodedEnd > encodedStart, `Compatibility Bootstrap 产物缺少 Base64 内容: ${pathMatch[1]}`);
    artifacts.set(pathMatch[1], encodedLine.slice(encodedStart + marker.length, encodedEnd));
  }
  const expected = [
    ['GCAC.WindowsCompatibilityAgent.exe', '../../../../agents/windows-compat-full-agent/dist/GCAC.WindowsCompatibilityAgent.exe'],
    ['gcac-agent-updater.exe', '../../../../agents/windows-compat-full-agent/dist/gcac-agent-updater.exe'],
    ['plugins/windows-runtime-discovery.exe', '../../../../agents/windows-compat-full-agent/dist/plugins/windows-runtime-discovery.exe'],
    ['web-iis/web-iis-agent-side-plugin.exe', '../../../../agents/windows-compat-full-agent/dist/web-iis/web-iis-agent-side-plugin.exe'],
  ] as const;
  assert.deepEqual([...artifacts.keys()].sort(), expected.map(([path]) => path).sort(), 'Compatibility Bootstrap 只能分发四个 Go 产物');
  for (const [relativePath, sourcePath] of expected) {
    const encoded = artifacts.get(relativePath);
    assert.ok(encoded, `Compatibility Bootstrap 缺少 ${relativePath}`);
    const expectedHash = createHash('sha256').update(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), sourcePath))).digest('hex');
    const actualHash = createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex');
    assert.equal(actualHash, expectedHash, `Compatibility Bootstrap 产物哈希不匹配: ${relativePath}`);
  }
}

async function createTestApp() {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  return configureTestAuth(createApp({ db: database }));
}

function requestHeaders(tenantId: string, requestId: string, extra: Record<string, string> = {}): Record<string, string> {
  return testAuthHeaders('agent_install_test', tenantId, {
    'x-request-id': requestId,
    ...extra,
  });
}
