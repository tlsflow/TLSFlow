-- 安装前固定 Agent 资产路由；令牌仅保存摘要，明文只进入一次性安装会话。
create table pg_agent_gateway_routes (
 tenant_id text not null,
 agent_key text not null,
 gateway_id text not null,
 token_hash text not null,
 upstream_targets jsonb not null,
 install_expires_at timestamptz not null,
 created_at timestamptz not null default now(),
 primary key (tenant_id, agent_key)
);
create index idx_agent_gateway_routes_gateway on pg_agent_gateway_routes(tenant_id,gateway_id);
