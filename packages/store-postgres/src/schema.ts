/**
 * Schema migrations, applied in order inside the store's Postgres schema. The table
 * `schema_version` records how many have run. Never edit a released migration; append one.
 *
 * Layout (design 02, "Store"): one table per document kind with the encoded JSON document as
 * text (exact round trips; `jsonb` would reorder keys), plus columns for the working sets.
 * `$schema` is replaced by the quoted schema name.
 */
export const migrations: readonly string[] = [
  `
  create table $schema.trigger_doc (id text primary key, doc text not null);
  create table $schema.thread_doc (id text primary key, doc text not null);
  create table $schema.decision_doc (id text primary key, doc text not null);
  create table $schema.disposition_doc (id text primary key, doc text not null);

  create table $schema.ticket_doc (
    id text primary key,
    doc text not null,
    status text not null,
    created_at timestamptz not null
  );
  create index ticket_by_open on $schema.ticket_doc (created_at, id) where status = 'open';

  create sequence $schema.effect_seq;
  create table $schema.effect (
    kind text not null,
    key text not null,
    payload text not null,
    order_key text,
    seq bigint not null,
    generation integer not null,
    attempts integer not null,
    due_at timestamptz,
    last_error text,
    primary key (kind, key)
  );
  create index effect_by_seq on $schema.effect (seq);
  create index effect_by_order on $schema.effect (order_key, seq);
  create index effect_by_due on $schema.effect (due_at) where due_at is not null;

  create table $schema.lease (
    name text primary key,
    owner text not null,
    expires_at timestamptz not null
  );
  `,
  `
  alter table $schema.decision_doc
    add column kind text, add column playbook text, add column at timestamptz;
  update $schema.decision_doc set
    kind = doc::jsonb ->> 'kind',
    playbook = doc::jsonb ->> 'playbook',
    at = (doc::jsonb -> 'at' ->> '$date')::timestamptz;
  alter table $schema.decision_doc alter column kind set not null, alter column at set not null;
  create index decision_by_at on $schema.decision_doc (at, id);

  create table $schema.kv (key text primary key, value text not null);
  `,
  `
  create table $schema.tool_call_doc (id text primary key, doc text not null);
  `,
];
