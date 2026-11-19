-- 001_schema_inicial: schema multi-tenant do Sistema B.
-- Nomes não colidem com o legado (clientes, campanhas, mensagens, opt_outs,
-- jobs, controle_fila, webhook_logs, priorizacoes, priorizacao_resultados,
-- mapeamento_tags).

create table tenants (
  id bigserial primary key,
  name text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table users (
  id bigserial primary key,
  tenant_id bigint not null references tenants (id) on delete cascade,
  email text not null unique check (email = lower(email)),
  password_hash text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table sessions (
  token_hash text primary key,
  user_id bigint references users (id) on delete cascade,
  is_admin boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  check (is_admin or user_id is not null)
);

create table connections (
  tenant_id bigint primary key references tenants (id) on delete cascade,
  phone_id text not null unique,
  waba_id text not null,
  token_enc text not null,
  updated_at timestamptz not null default now()
);

create table campaigns (
  id bigserial primary key,
  tenant_id bigint not null references tenants (id),
  request_key text not null,
  name text not null,
  mode text not null check (mode in ('simulation', 'real')),
  template_name text not null,
  language text not null,
  template_snapshot jsonb not null default '{}',
  mapping jsonb not null default '{}',
  header_media_id text,
  phone_id text not null,
  status text not null check (status in ('scheduled', 'running', 'paused', 'completed', 'cancelled')),
  scheduled_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, request_key)
);

create index campaigns_status_scheduled_at_idx on campaigns (status, scheduled_at);

create table messages (
  id bigserial primary key,
  campaign_id bigint not null references campaigns (id) on delete cascade,
  tenant_id bigint not null references tenants (id),
  phone text not null,
  data jsonb not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'simulated', 'accepted', 'error', 'blocked', 'uncertain', 'cancelled')),
  meta_id text unique,
  error text,
  updated_at timestamptz,
  delivery_status text check (delivery_status in ('sent', 'delivered', 'read', 'failed')),
  delivery_updated_at timestamptz,
  unique (campaign_id, phone)
);

create index messages_campaign_id_status_idx on messages (campaign_id, status);

create table optouts (
  tenant_id bigint not null references tenants (id) on delete cascade,
  phone text not null,
  source text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, phone)
);

create table webhook_events (
  event_key text primary key,
  received_at timestamptz not null default now()
);

create table inbound_messages (
  meta_id text primary key,
  tenant_id bigint references tenants (id),
  phone text not null,
  text text,
  received_at timestamptz not null default now()
);
