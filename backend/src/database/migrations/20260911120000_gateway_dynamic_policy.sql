-- 连接选择与策略回执分离；绑定只保存目标身份，地址始终来自资产登记。
create table pg_gateway_target_bindings (
  tenant_id text not null,
  target_id text not null,
  gateway_id text not null,
  primary key (tenant_id, target_id)
);
create index pg_gateway_target_bindings_gateway_idx on pg_gateway_target_bindings (tenant_id, gateway_id);
create table pg_gateway_policy_state (
  tenant_id text not null,
  gateway_id text not null,
  state jsonb not null,
  primary key (tenant_id, gateway_id)
);
