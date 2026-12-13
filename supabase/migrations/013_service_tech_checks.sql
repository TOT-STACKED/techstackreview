-- SERVICE event check-in tech check (service-check/ page + service-checkin function).
-- While guests queue at a SERVICE event, staff pick them from the Luma guest
-- list and tap which EPOS, inventory and workforce management system they
-- use. Each row is one entry in the San Sebastián prize draw and feeds the
-- Intelligence data.
--
-- Guest details come from Luma on the server, never from the browser.
-- One row per guest per event: submitting again updates the answers.
--
-- RLS is on with no policies: only the service-checkin function (service
-- role) reads or writes.

create table if not exists public.service_tech_checks (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    event_id text not null,
    event_name text,
    luma_guest_id text not null,
    guest_name text,
    guest_email text,
    company text,
    job_title text,
    epos text not null,
    inventory text not null,
    workforce text not null,
    entered_draw boolean not null default true,
    unique (event_id, luma_guest_id)
);

create index if not exists service_tech_checks_event_idx on public.service_tech_checks (event_id);

alter table public.service_tech_checks enable row level security;
