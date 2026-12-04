/**
 * Schema migrations, applied in order. `PRAGMA user_version` records how many have run.
 * Never edit a released migration; append a new one.
 *
 * Layout (design 02, "Store"): one table per document kind with the encoded JSON document,
 * plus generated columns and indexes for the working sets.
 */
export const migrations: readonly string[] = [
  `
  create table trigger_doc (id text primary key, doc text not null) strict;
  create table thread_doc (id text primary key, doc text not null) strict;
  create table decision_doc (id text primary key, doc text not null) strict;

  create table ticket_doc (
    id text primary key,
    doc text not null,
    status text generated always as (json_extract(doc, '$.status')) virtual,
    created_at text generated always as (json_extract(doc, '$.createdAt."$date"')) virtual
  ) strict;
  create index ticket_open on ticket_doc (status, created_at, id);

  create table effect (
    kind text not null,
    key text not null,
    payload text not null,        -- encoded document
    order_key text,
    seq integer not null,
    generation integer not null,
    attempts integer not null,
    due_at integer,               -- epoch ms; null: parked
    last_error text,
    primary key (kind, key)
  ) strict;
  create index effect_seq on effect (seq);
  create index effect_order on effect (order_key, seq);

  create table lease (
    name text primary key,
    owner text not null,
    expires_at integer not null   -- epoch ms
  ) strict;

  create table counter (name text primary key, value integer not null) strict;
  insert into counter (name, value) values ('effect_seq', 0);
  `,
  `
  create table disposition_doc (id text primary key, doc text not null) strict;
  `,
  `
  alter table decision_doc add column kind text
    generated always as (json_extract(doc, '$.kind')) virtual;
  alter table decision_doc add column playbook text
    generated always as (json_extract(doc, '$.playbook')) virtual;
  alter table decision_doc add column at text
    generated always as (json_extract(doc, '$.at."$date"')) virtual;
  create index decision_by_at on decision_doc (at, id);

  create table kv (key text primary key, value text not null) strict;
  `,
  `
  create table tool_call_doc (id text primary key, doc text not null) strict;
  `,
];
