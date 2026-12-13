-- Non-operators (suppliers, partners: usually paid tickets) check in on the
-- iPad without the tech questions. Only operators can win the San Sebastián
-- draw, so their rows have guest_type 'non_operator', entered_draw false and
-- no EPOS / inventory / workforce answers. The draw and the Intelligence data
-- should only read guest_type = 'operator'.

alter table public.service_tech_checks
    alter column epos drop not null,
    alter column inventory drop not null,
    alter column workforce drop not null,
    add column if not exists guest_type text not null default 'operator'
        check (guest_type in ('operator', 'non_operator')),
    add column if not exists ticket_name text,
    add column if not exists paid_ticket boolean not null default false;
