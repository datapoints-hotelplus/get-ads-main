-- ADSCAN Reach (Portfolio "cost_per_result" templates, e.g. AWN): Facebook's
-- objective-aware cost_per_result per campaign over the 7-day window ending on
-- data_date, fetched when the newest data date is scanned. Daily rows can't give
-- it: Reach counts unique people, so summing days over-counts. Stored so opening
-- ADSCAN never calls Facebook. campaign_id '_claim' = marker row: this data date
-- is taken. Alert episodes live in adscan_alerts (metric = 'cost_per_result').
create table if not exists public.adscan_cpr (
  campaign_id      text        not null,
  data_date        date        not null,             -- last day of the 7-day window
  account_id       text        not null default '',  -- bare id, as in ads_rawdata
  spend            numeric     not null default 0,
  results          numeric     not null default 0,
  cost_per_result  numeric     not null default 0,
  fetched_at       timestamptz not null default now(),
  primary key (campaign_id, data_date)
);

alter table public.adscan_cpr disable row level security;
