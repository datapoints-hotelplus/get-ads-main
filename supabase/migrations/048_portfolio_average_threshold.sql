-- /facebook/portfolio: colour a KPI by how much worse than the average of the shown accounts it is.
-- threshold_mode 'fixed' keeps green_min / yellow_min; 'average' uses yellow_pct / red_pct (% worse than average).
alter table public.ads_portfolio_templates
  add column if not exists threshold_mode text not null default 'fixed' check (threshold_mode in ('fixed', 'average')),
  add column if not exists yellow_pct numeric check (yellow_pct >= 0),
  add column if not exists red_pct numeric check (red_pct >= 0);
