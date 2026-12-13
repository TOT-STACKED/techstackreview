-- 0-10 "would you recommend it?" scores for each system (optional; null when
-- skipped, or when the answer isn't a product, like None or Spreadsheets),
-- and the Intelligence submission each operator's check-in feeds.
-- service-checkin writes the operator's answers into public.submissions in
-- the same shape as the Intelligence form (stack + product_nps), so they
-- reach Slack, the Airtable Master Lead Sheet, Zoho and the portal's Tech
-- Check through the existing submissions_to_slack trigger.

alter table public.service_tech_checks
    add column if not exists epos_score smallint check (epos_score between 0 and 10),
    add column if not exists inventory_score smallint check (inventory_score between 0 and 10),
    add column if not exists workforce_score smallint check (workforce_score between 0 and 10),
    add column if not exists submission_id uuid references public.submissions (id) on delete set null;
