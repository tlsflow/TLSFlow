# Gateway Agent（gcac-gateway-agent）

独立于 Full Agent 的网关代理：**独立二进制、独立配置 schema、独立端口与独立安装路径**。
只承载网关职责，不包含 Full Agent 的本地计划执行、事实采集、Web 库存与证书操作。

## 职责

- **TCP 中继（Gateway Relay）**：只做私有密钥认证 + 网络层转发，不解析任何应用协议。
  - 握手协议 `gcac.gateway-relay/v1`：网关下发随机 `challenge`（hex）→ 客户端对 `challenge + ":" + host + ":" + port` 做 Ed25519 签名 → 网关用 `relayClientPublicKeys` 验证 → 通过后返回 `{"ok":true}` 并双向透传原始字节。
  - `relayAllowedTargets` 只接受精确主机名、IP 或 CIDR；`relayAllowedPorts` 必须显式列出目标端口。
  - 签名通过不代表目标获准：Relay 会重新解析 DNS，拒绝回环、私网、链路本地、保留地址和云元数据地址；私网目标只有在显式 IP/CIDR 白名单中才可访问。

Gateway 不拉取、确认或提交 Agent Task，不执行探测任务，不生成 Receipt/Evidence，也不轮询业务结果。旧 `GatewayTask`/业务转发代码只能保留为历史兼容或负向测试，不能接入 Gateway 运行时。

## 独立配置（schema `gcac.gateway-agent.v1`）

| 项 | 值 |
| --- | --- |
| 管理端口 | `managementPort` 默认 **18935**（Full Agent 为 18930/18931/18932） |
| 中继端口 | `relayPort` 默认 **18934** |
| Linux 安装路径 | `/opt/gcac/gateway`、`/etc/gcac/gateway`、`/var/lib/gcac/gateway`、`/var/log/gcac/gateway` |
| Windows 安装路径 | `C:\Program Files\GCAC\Gateway`、`C:\ProgramData\GCAC\Gateway\{config,data,logs}` |
| 服务名 | `gcac-gateway-agent` |

关键配置项：`controlPlaneUrl`、`tenantId`、`agentKey`、`enrollmentToken`、`zone`、
`relayEnabled`、`relayListenAddress`、`relayPort`、`relayClientPublicKeys`（hex ed25519 公钥，兼容字符串或数组）、
`relayAllowedTargets`、`relayAllowedPorts`、`relayIdleTimeoutSeconds`。

安全边界：缺少客户端公钥时中继启动失败；旧静态模式缺少目标/端口白名单也启动失败。新 managed 模式允许空策略上线，但拒绝所有目标连接；握手限时 10 秒；并发会话上限 128；空闲超时强制断开；进程关闭时主动关闭所有活动连接。

## 构建

单一源码同时构建 Linux 与 Windows：

```bash
./build.sh
```

产物位于 `dist/`：`gcac-gateway-agent.linux-{amd64,arm64}`、`gcac-gateway-agent.windows-{amd64,arm64}.exe`；根目录 `gcac-gateway-agent` 为 Linux amd64 副本。

## 运行

```bash
./gcac-gateway-agent run --config=/etc/gcac/gateway/agent.config.json
./gcac-gateway-agent self-check --config=/etc/gcac/gateway/agent.config.json
./gcac-gateway-agent version
```

Linux systemd 安装：

```bash
GCAC_SKIP_RELEASE_SIGNATURE_VERIFY=bootstrap-fixed-bundle \
SERVICE_NAME=gcac-gateway-agent DISPLAY_NAME="GCAC Gateway Agent" \
INSTALL_ROOT=/opt/gcac/gateway CONFIG_DIR=/etc/gcac/gateway \
DATA_DIR=/var/lib/gcac/gateway LOG_DIR=/var/log/gcac/gateway \
bash linux/install-systemd.sh
```

Windows 由控制面 bootstrap 脚本安装（服务名 `gcac-gateway-agent`，自动放行 18934/18935 防火墙规则）。

## 测试

```bash
go test ./...
```

## 自动策略（0.1.1）

新安装使用 `relayPolicyMode: "managed"`，安装界面只需平台和区域。在 Gateway 详情中选择已登记资产或应用后，控制面从登记端点自动生成地址与端口配对规则，通过默认 10 秒心跳响应下发 Ed25519 签名快照；下一次心跳确认生效版本。

无需重启服务。解绑、切换、目标地址/端口变更、禁用或删除在后续心跳重新生成策略。没有目标的空策略拒绝所有转发；网络中断超过 60 秒或进程重启后首次同步前也拒绝新连接。撤销不强制关闭已经建立的业务流，其仍按原有超时结束。

策略仅绑定精确 host:port，允许登记的私网端点，不接受 CIDR 扩权；回环、链路本地和云元数据地址仍被拒绝。手写静态配置在不设置 managed 模式时保留兼容，但不会获得动态更新。

## 一键脚本安装（0.1.2）

在 Gateway 页面选择平台和区域，点击“生成安装命令”并复制。在 Linux 终端使用具有 sudo 权限的账户执行，在 Windows 管理员 PowerShell 中执行。命令通过一次性安装会话下载脚本，脚本安装 Gateway 专用产物并注册服务；不需要手工处理安装材料 JSON。

Linux 使用 systemd，Windows 已实现 SCM（服务控制管理器）的 `service run` 入口及停止/关机处理。服务名固定为 `gcac-gateway-agent`，安装目录、配置目录和防火墙规则独立于 Full Agent，管理端口为 18935，Relay 端口为 18934。

Windows 产物为交叉编译结果，真实 Windows 安装、启动和停止验收尚未完成，不能把构建通过视为真机验收通过。

Linux bootstrap 的配置由控制面生成，目标主机无需 Node.js、Python 或 jq；仍需 Bash、curl、tar 及 systemd 等系统安装工具。
