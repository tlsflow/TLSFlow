---
title: Gateway
description: 管理 Gateway 网络转发节点并查看其状态
docStatus: implemented
productVersion: v1.0.0
sourceLocale: zh-CN
locale: zh-CN
specRefs: []
codeRefs:
  - web/src/views/gateways/GatewaysView.vue
  - backend/src/modules/gateways
testRefs: []
lastVerified: 2026-08-22
---

# Gateway

Gateway 是部署在隔离网络中的转发节点。当控制平面无法直接连接目标设备时，Gateway 负责转发连接。它不安装证书，也不能替代目标主机上的 Agent。

## 安装 Gateway

1. 进入“资产中心 → Gateway”，点击“添加 Gateway Agent”。
2. 选择运行平台（Linux 或 Windows）。
3. 填写服务区域。新安装不再填写目标地址或端口白名单。
4. 点击“生成安装命令”并复制。在 Linux 终端使用具有 sudo 权限的账户执行，或在 Windows 管理员 PowerShell 中执行；脚本自动下载产物并安装服务。
5. 安装完成后回到列表，等待状态变为“在线”，确认最近心跳时间正常。


## 查看状态并用于连接

1. 列表显示 Agent 主机名、区域、上报 IP 地址和 Agent 版本；缺少主机名的旧记录显示原名称或编号。点击主机名打开详情，查看连接状态、所在区域、当前任务数、可用容量、成功率和最近联系时间。
2. 在资产添加或资产详情中选择是否通过 Gateway 连接，并选择具体网关。应用会继承所属资产的连接设置。
3. Gateway 详情展示当前通过该网关访问的资产/应用授权目标、实际端点和最近中转会话；资产切换、地址变更、禁用或删除会自动更新策略。
4. 可从详情快捷进入关联的应用资产和执行记录。

Gateway 离线时，依赖它的连接、发现和部署可能失败或等待。先恢复 Gateway，再确认目标设备状态并重试。当前版本不提供自动故障转移或集群能力。

自动授权生效只表示网络规则已应用，不代表业务执行链路已打通。Windows 服务运行入口已实现，真实主机安装、启动和停止验收尚未完成。
