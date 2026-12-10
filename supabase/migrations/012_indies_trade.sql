-- The Indies (weareservice.co.uk/the-indies): independents tell us when
-- they open and what they offer people who work in hospitality.
-- Rows arrive as 'pending' from the indies-trade function and only show on
-- the public map once someone approves them from Slack.
--
-- RLS is on with no policies: only the indies-trade function (service role)
-- reads or writes. The public map gets approved rows through that function,
-- never the contact name or email.

create table if not exists public.indies_trade (
    id uuid primary key default gen_random_uuid(),
    created_at timestamptz not null default now(),
    venue text not null,
    town text not null,
    venue_type text,
    postcode text,
    region text,
    lat double precision,
    lon double precision,
    open_mon_tue boolean not null default false,
    open_late boolean not null default false,
    trade_offer text,
    loves text,
    contact_name text,
    contact_email text,
    status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
    decided_at timestamptz
);

create index if not exists indies_trade_status_idx on public.indies_trade (status);

alter table public.indies_trade enable row level security;
