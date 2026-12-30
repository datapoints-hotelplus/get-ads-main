/**
 * lib/adscan.ts
 * ADSCAN alert engine — pure, no DB. Takes daily ad rows from ads_rawdata and
 * the Portfolio KPI templates, returns one verdict per campaign.
 *
 *   - Which campaigns: name starts with a template's campaign_filter prefix
 *     (MES / PL / ENG …), same matching as /api/portfolio.
 *   - Thresholds: withAverages() — the template's 🟡 / 🔴 % over the average of
 *     every hotel, the Portfolio rule. Below green ok, below yellow medium, else
 *     critical; ≥ 30% better than green = good news.
 *   - Window: the last WINDOW days that have data (not "today" — the sync can lag).
 *
 * Cost-per-result templates are judged per campaign from the daily rows.
 * Reach (cost_per_result on AWN) uses Facebook's own value (evaluateCpr). Frequency is judged per HOTEL
 * (evaluateFrequency): it needs de-duplicated reach over the window, which daily
 * rows can't give — summing daily reach counts the same person every day — so the
 * reach comes from Facebook at account level, the way Portfolio gets it.
 */

import { average, pcts } from "./portfolio.ts";

export const WINDOW = 7;
export const TREND_DAYS = 30;
export const MIN_SPEND = 100; // ponytail: one global weekly floor; per-template if small campaigns need judging
export const GOOD_MARGIN = 0.7;
export const FOLLOW_DAYS = 7; // after แก้แล้ว / ไม่แก้: hidden from ต้องแก้ and Slack this long; still red on day 8 → back

/** Template metric → the ads_rawdata column that counts one result. */
export const RESULT_COL: Record<string, { col: keyof RawRow; label: string; metric: string }> = {
  cost_per_message: { col: "messaging_conversations_started", label: "Messages", metric: "Cost per Message" },
  cost_per_like: { col: "page_likes", label: "Page Likes", metric: "Cost per Like" },
  cost_per_engagement: { col: "post_engagement", label: "Engagements", metric: "Cost per Engagement" },
  cost_per_lead: { col: "leads", label: "Leads", metric: "Cost per Lead" },
  cost_per_purchase: { col: "purchases", label: "Purchases", metric: "Cost per Purchase" },
};

export const DONE_CHOICES = ["ปิด Ad Set / Ad", "ย้าย Budget", "ลด Budget", "เพิ่ม Budget", "ขยาย Audience", "เปลี่ยน Creative", "อื่น ๆ"];
export const SKIP_CHOICES = ["ลูกค้าสั่งให้คงไว้", "กำลังทดสอบอยู่", "ข้อมูลน่าจะไม่ถูกต้อง", "งบหมด ลูกค้ายังไม่เติม", "อื่น ๆ"];

export type RawRow = {
  account_id: string; account_name: string;
  campaign_id: string; campaign_name: string;
  adset_id: string; adset_name: string; ad_id: string; ad_name: string;
  date_start: string;
  spend: number; impressions: number; inline_link_clicks: number;
  messaging_conversations_started: number; page_likes: number; post_engagement: number; leads: number; purchases: number;
};

export type Template = {
  name: string; metric: string; direction: string;
  green_min: number | null; yellow_min: number | null;
  green_op: string; yellow_op: string; campaign_filter: string | null;
  yellow_pct?: number | null; red_pct?: number | null;
};

export type Sev = "critical" | "medium" | "good" | "ok" | "wait" | "follow";
export type Mark = "" | "bad" | "good";

export type Node = {
  name: string; sub?: string; spend: number; share: number; res: number;
  cpr: number | null; cpm: number | null; ctr: number | null; mark: Mark;
};

export type Verdict = {
  id: string; // campaign_id
  sev: Sev; kind: "issue" | "good" | "ok";
  hotel: string; hotelId: string; campaign: string; template: string; templateMetric: string;
  metric: string; resLabel: string; green: number; yellow: number; dec: number;
  windowFrom: string; windowTo: string; dataDays: number;
  spend: number; res: number; value: number | null;
  deltaPct: number | null;
  level: "Ad Set" | "Ad"; culprit?: Node; best?: Node;
  /** "freq" = a hotel-level Frequency alert: value is a ratio, not money, and there is no daily trend or Ad Set tree. */
  unit?: "freq";
  headline: string; action: string; why: string; effect: string; analysis: string;
  dates: string[]; trend: (number | null)[]; band: [number, number] | null;
  tree: Node & { sets: (Node & { ads: Node[] })[] };
};

// ── small helpers ──
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
export const thDate = (iso: string) =>
  new Date(iso + "T00:00:00Z").toLocaleDateString("th-TH", { day: "numeric", month: "short", timeZone: "UTC" });
const cmp = (v: number, op: string, t: number) => (op === "<" ? v < t : op === ">" ? v > t : op === ">=" ? v >= t : v <= t);
/** A verdict's value as text: Frequency as a plain ratio, everything else as money. */
export const val = (a: { unit?: "freq"; dec: number }, v: number | null) => (v == null ? "—" : a.unit === "freq" ? v.toFixed(a.dec) : money(v, a.dec));
export const money = (v: number | null, dec: number) => (v == null ? "—" : "฿" + v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }));
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  return s[Math.floor(i)] + (s[Math.ceil(i)] - s[Math.floor(i)]) * (i - Math.floor(i));
};

type Agg = { spend: number; res: number; impr: number; clicks: number };
const emptyAgg = (): Agg => ({ spend: 0, res: 0, impr: 0, clicks: 0 });
function add(a: Agg, r: RawRow, col: keyof RawRow) {
  a.spend += +r.spend || 0;
  a.res += +(r[col] as number) || 0;
  a.impr += +r.impressions || 0;
  a.clicks += +r.inline_link_clicks || 0;
}
/** Spent but got nothing = infinitely expensive, so it sorts as the worst. */
const costOf = (a: Agg) => (a.res > 0 ? a.spend / a.res : a.spend > 0 ? Infinity : null);
const node = (name: string, a: Agg, total: number, sub?: string): Node => ({
  name, sub, spend: a.spend, share: pct(a.spend, total), res: a.res,
  cpr: costOf(a), cpm: a.impr > 0 ? (a.spend / a.impr) * 1000 : null, ctr: a.impr > 0 ? (a.clicks / a.impr) * 100 : null, mark: "",
});

/** A lower-is-better template whose campaign_filter prefix matches the name. */
const usable = (t: Template, campaignName: string) =>
  t.direction === "lower_better" &&
  (t.campaign_filter ?? "").split(",").map((p) => p.trim()).filter(Boolean).some((p) => campaignName.startsWith(p));

export function templateFor(campaignName: string, templates: Template[]): Template | null {
  return templates.find((t) => RESULT_COL[t.metric] && usable(t, campaignName)) ?? null;
}

/**
 * Fills each template's limits from the average, like Portfolio: one value per hotel over
 * the window, their mean, then 🟡 / 🔴 % above it. Pass EVERY hotel's rows / reach / cpr,
 * not just one user's, or a portfolio that is expensive throughout looks normal.
 * No average (no hotel has a result) → null limits → evaluate*() skips the template.
 */
export function withAverages(
  templates: Template[], rows: RawRow[], latest: string,
  reach: Map<string, AccountReach> = new Map(), cpr: Map<string, CampaignCpr> = new Map(),
): Template[] {
  const from = addDays(latest, -(WINDOW - 1));
  const win = rows.filter((r) => r.date_start >= from && r.date_start <= latest);
  return templates.map((t) => {
    const perHotel = new Map<string, { spend: number; res: number }>();
    const put = (acct: string, spend: number, res: number) => {
      const a = perHotel.get(acct) ?? { spend: 0, res: 0 };
      perHotel.set(acct, { spend: a.spend + spend, res: a.res + res });
    };
    if (t.metric === "frequency") {
      for (const [acct, r] of reach) put(acct, r.impressions, r.reach);
    } else if (t.metric === CPR_METRIC) {
      const seen = new Set<string>();
      for (const r of win) {
        const fb = cpr.get(r.campaign_id);
        if (!fb || seen.has(r.campaign_id) || !usable(t, r.campaign_name)) continue;
        seen.add(r.campaign_id);
        // spend ÷ cost_per_result, not fb.results: stays in the unit Facebook prices in.
        // ponytail: people reached by two campaigns of one hotel count twice; Portfolio's extra de-duplicated call if it matters.
        put(r.account_id, fb.spend, fb.cost_per_result > 0 ? fb.spend / fb.cost_per_result : 0);
      }
    } else if (RESULT_COL[t.metric]) {
      const { col } = RESULT_COL[t.metric];
      for (const r of win) if (usable(t, r.campaign_name)) put(r.account_id, +r.spend || 0, +(r[col] as number) || 0);
    }
    const avg = average([...perHotel.values()].map((a) => (a.res > 0 && a.spend > 0 ? a.spend / a.res : null)));
    const { yellow, red } = pcts({ direction: "lower_better", yellow_pct: t.yellow_pct, red_pct: t.red_pct });
    return {
      ...t, green_op: "<", yellow_op: "<", // Portfolio: exactly at the % already counts as 🟡 / 🔴
      green_min: avg == null ? null : avg * (1 + yellow / 100), yellow_min: avg == null ? null : avg * (1 + red / 100),
    };
  });
}

/**
 * One verdict per campaign that matches a template and spent in the window.
 * `latest` is the newest date_start in the data.
 */
export function evaluate(rows: RawRow[], templates: Template[], latest: string): Verdict[] {
  const windowFrom = addDays(latest, -(WINDOW - 1));
  const trendFrom = addDays(latest, -(TREND_DAYS - 1));
  const dates = Array.from({ length: TREND_DAYS }, (_, i) => addDays(trendFrom, i));

  const byCampaign = new Map<string, RawRow[]>();
  for (const r of rows) (byCampaign.get(r.campaign_id) ?? byCampaign.set(r.campaign_id, []).get(r.campaign_id)!).push(r);

  const out: Verdict[] = [];
  for (const [cid, crow] of byCampaign) {
    const first = crow[0];
    const t = templateFor(first.campaign_name, templates);
    if (!t || t.green_min == null || t.yellow_min == null) continue;
    const { col, label: resLabel, metric } = RESULT_COL[t.metric];
    const green = Number(t.green_min), yellow = Number(t.yellow_min);
    const dec = green < 1 ? 3 : green < 10 ? 2 : 0;

    const win = crow.filter((r) => r.date_start >= windowFrom && r.date_start <= latest);
    const total = emptyAgg();
    win.forEach((r) => add(total, r, col));
    if (total.spend <= 0) continue; // not running this week

    // Daily campaign cost for the trend line.
    const daily = new Map<string, Agg>();
    for (const r of crow) add(daily.get(r.date_start) ?? daily.set(r.date_start, emptyAgg()).get(r.date_start)!, r, col);
    const trend = dates.map((d) => {
      const a = daily.get(d);
      return a && a.res > 0 ? a.spend / a.res : null;
    });
    const prior = dates.filter((d) => d < windowFrom).map((d) => trend[dates.indexOf(d)]).filter((v): v is number => v != null);
    const band: [number, number] | null = prior.length >= 7 ? [quantile(prior, 0.25), quantile(prior, 0.75)] : null;

    // Hierarchy for the window.
    const sets = new Map<string, { name: string; agg: Agg; ads: Map<string, { name: string; agg: Agg }> }>();
    for (const r of win) {
      const s = sets.get(r.adset_id) ?? sets.set(r.adset_id, { name: r.adset_name, agg: emptyAgg(), ads: new Map() }).get(r.adset_id)!;
      add(s.agg, r, col);
      const ad = s.ads.get(r.ad_id) ?? s.ads.set(r.ad_id, { name: r.ad_name, agg: emptyAgg() }).get(r.ad_id)!;
      add(ad.agg, r, col);
    }
    const tree = {
      ...node(first.campaign_name, total, total.spend),
      sets: [...sets.values()]
        .sort((a, b) => b.agg.spend - a.agg.spend)
        .map((s) => ({
          ...node(s.name, s.agg, total.spend, `${s.ads.size} Ad`),
          ads: [...s.ads.values()].sort((a, b) => b.agg.spend - a.agg.spend).map((ad) => node(ad.name, ad.agg, s.agg.spend)),
        })),
    };

    // Compare siblings at the level where the money splits: Ad Sets, or the
    // Ads of the only Ad Set (whose spend is the campaign's, so shares match).
    const level: "Ad Set" | "Ad" = tree.sets.length > 1 ? "Ad Set" : "Ad";
    const kids: Node[] = level === "Ad Set" ? tree.sets : tree.sets[0].ads;

    const value = costOf(total);
    const dataDays = new Set(crow.map((r) => r.date_start)).size;
    const base = {
      id: cid, hotel: first.account_name, hotelId: "act_" + first.account_id, campaign: first.campaign_name,
      template: t.name, templateMetric: t.metric, metric, resLabel, green, yellow, dec,
      windowFrom, windowTo: latest, dataDays, spend: total.spend, res: total.res,
      value: value === Infinity ? null : value, level, dates, trend, band, tree,
    };
    const deltaPct = value != null && value !== Infinity ? Math.round(((value - green) / green) * 100) : null;
    const fmt = (v: number | null) => (v === Infinity ? `ยังไม่มี ${resLabel}` : money(v, dec));

    // New campaigns are judged on the days they have, like Portfolio (business call, 2026-11-12);
    // MIN_SPEND is the only guard against judging on too little data.
    if (total.spend < MIN_SPEND) {
      out.push({ ...base, kind: "ok", sev: "ok", deltaPct, headline: `Spend ${WINDOW} วัน ${money(total.spend, 0)} น้อยเกินกว่าจะตัดสิน`, action: "", why: "", effect: "", analysis: "" });
      continue;
    }

    const isGood = value != null && value <= green * GOOD_MARGIN;
    const sev: Sev = value == null || value === Infinity || !cmp(value, t.yellow_op, yellow) ? "critical"
      : !cmp(value, t.green_op, green) ? "medium" : isGood ? "good" : "ok";
    const kind = sev === "critical" || sev === "medium" ? "issue" : sev === "good" ? "good" : "ok";

    const priced = kids.filter((k) => k.cpr != null && k.cpr !== Infinity);
    const best = kids.length > 1 ? [...priced].sort((a, b) => a.cpr! - b.cpr!)[0] : undefined;
    const culprit = kind === "issue" && kids.length > 1
      ? [...kids].filter((k) => k.share >= 15 && k.cpr != null && k.cpr > green && k !== best).sort((a, b) => b.cpr! - a.cpr!)[0]
      : kind === "good" && kids.length > 1 ? [...priced].sort((a, b) => b.cpr! - a.cpr!).find((k) => k !== best && k.cpr! > green) : undefined;
    if (culprit) culprit.mark = "bad";
    if (best && (kind !== "issue" || best.cpr! <= green)) best.mark = "good";
    const bestOk = best?.mark === "good" ? best : undefined;

    const overDays = trend.slice(-WINDOW).filter((v) => v != null && v > green).length;
    const bandTxt = band ? ` · ช่วงก่อนหน้าอยู่ราว ${money(band[0], dec)}–${money(band[1], dec)}` : "";
    let headline = "", action = "", why = "", effect = "";
    if (kind === "issue") {
      headline = value === Infinity
        ? `ใช้งบ ${money(total.spend, 0)} แต่ยังไม่ได้ ${resLabel} เลยใน ${WINDOW} วัน`
        : `${metric} ครั้งละ ${fmt(value)} (เกณฑ์ ≤ ${money(green, dec)})`;
      if (culprit) {
        action = `ลด Budget หรือปิด ${level} “${culprit.name}”` + (bestOk ? ` แล้วย้ายไปที่ ${level} “${bestOk.name}”` : "");
        why = `${level} นี้ใช้งบ ${culprit.share}% ของ Campaign แต่ได้ ${resLabel} ${pct(culprit.res, total.res)}% — ครั้งละ ${fmt(culprit.cpr)}` +
          (bestOk ? ` ขณะที่ “${bestOk.name}” ได้ครั้งละ ${fmt(bestOk.cpr)}` : "");
        const rest = { s: total.spend - culprit.spend, r: total.res - culprit.res };
        effect = rest.r > 0 ? `ถ้าปิด ${level} นี้ และตัวอื่นได้ผลเท่าเดิม ${metric} ของ Campaign จะเหลือประมาณ ${money(rest.s / rest.r, dec)}` : "";
      } else {
        action = `ตรวจ Creative และ Audience ของทั้ง Campaign`;
        why = kids.length > 1 ? `ทุก ${level} แพงใกล้เคียงกัน ไม่มีตัวไหนฉุดชัดเจน` : `Campaign นี้มี ${level} เดียว ปัญหาอยู่ที่ตัวมันเองทั้งหมด`;
      }
    } else if (kind === "good") {
      headline = `${metric} ครั้งละ ${fmt(value)} ถูกกว่าเกณฑ์ ${Math.abs(deltaPct ?? 0)}%`;
      const star = bestOk ?? kids[0];
      action = `พิจารณาเพิ่ม Budget ให้ ${level} “${star.name}”`;
      why = `${level} นี้ใช้งบ ${star.share}% ของ Campaign และได้ ${resLabel} ${pct(star.res, total.res)}% — ครั้งละ ${fmt(star.cpr)}`;
      if (culprit) effect = `ถ้าย้ายงบจาก “${culprit.name}” (ครั้งละ ${fmt(culprit.cpr)}) มาที่ตัวนี้ จะได้ ${resLabel} มากขึ้นจากงบเท่าเดิม`;
    }
    const analysis = `${WINDOW} วันล่าสุดเกินเกณฑ์ ${overDays} วัน${bandTxt}`;

    out.push({ ...base, kind, sev, deltaPct, culprit, best: bestOk, headline, action, why, effect, analysis });
  }
  return out.sort(bySev);
}

const SEV_ORDER: Record<Sev, number> = { critical: 0, medium: 1, good: 2, wait: 3, ok: 4, follow: 5 };
export const bySev = (a: Verdict, b: Verdict) => SEV_ORDER[a.sev] - SEV_ORDER[b.sev] || b.spend - a.spend;

// ── Frequency (hotel level) ──

/** Episode / alert id of a hotel's Frequency alert: "freq-" + bare account id (campaign ids are numeric, so no clash). */
export const FREQ_PREFIX = "freq-";
export type AccountReach = { reach: number; impressions: number };

/**
 * Portfolio's Frequency template, if a usable one exists: lower is better
 * and no campaign filter — a filtered template is a per-campaign KPI,
 * which would need per-campaign reach from Facebook (skipped, see docs).
 */
export function frequencyTemplate(templates: Template[]): Template | null {
  return (
    templates.find(
      (t) => t.metric === "frequency" && t.direction === "lower_better" && !(t.campaign_filter ?? "").trim(),
    ) ?? null
  );
}

/**
 * One verdict per hotel that spent in the window and has reach from Facebook.
 * Frequency = impressions ÷ reach of the whole account over the last WINDOW days
 * (Portfolio's formula and source). `reach` is keyed by bare account id.
 */
export function evaluateFrequency(rows: RawRow[], templates: Template[], reach: Map<string, AccountReach>, latest: string): Verdict[] {
  const t = frequencyTemplate(templates);
  if (!t || t.green_min == null || t.yellow_min == null) return [];
  const windowFrom = addDays(latest, -(WINDOW - 1));
  const green = Number(t.green_min), yellow = Number(t.yellow_min);

  const byAccount = new Map<string, RawRow[]>();
  for (const r of rows) {
    if (r.date_start < windowFrom || r.date_start > latest) continue;
    (byAccount.get(r.account_id) ?? byAccount.set(r.account_id, []).get(r.account_id)!).push(r);
  }

  const out: Verdict[] = [];
  for (const [acct, win] of byAccount) {
    const fb = reach.get(acct);
    if (!fb || !(fb.reach > 0)) continue;
    const spend = win.reduce((s, r) => s + (+r.spend || 0), 0);
    if (spend <= 0) continue; // not running this week
    const value = fb.impressions / fb.reach;
    const hotel = win[0].account_name;
    const f = value.toFixed(2);
    const byCampaign = new Map<string, number>();
    for (const r of win) byCampaign.set(r.campaign_name, (byCampaign.get(r.campaign_name) ?? 0) + (+r.impressions || 0));
    const impr = [...byCampaign.values()].reduce((s, x) => s + x, 0);
    const top = [...byCampaign].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, x]) => `${n} (${pct(x, impr)}%)`);

    const tree: Verdict["tree"] = { name: hotel, spend, share: 100, res: fb.reach, cpr: null, cpm: fb.impressions > 0 ? (spend / fb.impressions) * 1000 : null, ctr: null, mark: "", sets: [] };
    const base = {
      id: FREQ_PREFIX + acct, hotel, hotelId: "act_" + acct, campaign: "ทั้งโรงแรม (ทุก Campaign)",
      template: t.name, templateMetric: t.metric, metric: "Frequency", resLabel: "Reach", green, yellow, dec: 2, unit: "freq" as const,
      windowFrom, windowTo: latest, dataDays: new Set(win.map((r) => r.date_start)).size, spend, res: fb.reach, value,
      deltaPct: Math.round(((value - green) / green) * 100), level: "Ad Set" as const, dates: [], trend: [], band: null, tree,
    };
    if (spend < MIN_SPEND) {
      out.push({ ...base, kind: "ok", sev: "ok", headline: `Spend ${WINDOW} วัน ${money(spend, 0)} น้อยเกินกว่าจะตัดสิน`, action: "", why: "", effect: "", analysis: "" });
      continue;
    }
    const sev: Sev = !cmp(value, t.yellow_op, yellow) ? "critical" : !cmp(value, t.green_op, green) ? "medium" : "ok";
    const kind = sev === "ok" ? "ok" : "issue";
    out.push({
      ...base, kind, sev,
      headline: kind === "issue" ? `คนเห็นโฆษณาเฉลี่ย ${f} ครั้งใน ${WINDOW} วัน (เกณฑ์ ≤ ${green.toFixed(2)})` : `Frequency ${f} อยู่ในเกณฑ์`,
      action: kind === "issue" ? "ลดการซ้อนกันของกลุ่มเป้าหมายระหว่าง Campaign ขยาย Audience หรือเปลี่ยน Creative เพื่อไม่ให้คนเดิมเห็นโฆษณาซ้ำ ๆ" : "",
      why: kind === "issue" ? `${fb.impressions.toLocaleString("en-US")} impressions ต่อ ${fb.reach.toLocaleString("en-US")} คน (นับคนไม่ซ้ำทุก Campaign ของโรงแรม)` + (top.length ? ` · Campaign ที่ลงโฆษณามากสุด: ${top.join(", ")}` : "") : "",
      effect: "",
      analysis: kind === "issue" ? `ตัวเลขทั้งโรงแรม ไม่ใช่รายแคมเปญ: Reach ไม่ซ้ำข้ามทุก Campaign จาก Facebook ${WINDOW} วันล่าสุด เหมือนหน้า Portfolio` : "",
    });
  }
  return out.sort(bySev);
}

// ── Facebook cost_per_result (Reach / AWN) ──

/**
 * Templates on "cost_per_result" (Reach on AWN) can't be judged from daily rows:
 * Reach counts unique people, so summing days counts the same person every day.
 * The value comes from Facebook per campaign over the window — the Ads Manager
 * "Cost per result" Portfolio shows — fetched by the scan and stored in adscan_cpr.
 * Alert id = campaign_id, episode metric = CPR_METRIC (how the scan tells them apart).
 */
export const CPR_METRIC = "cost_per_result";
export type CampaignCpr = { spend: number; results: number; cost_per_result: number };

/** The cost_per_result template for a campaign, unless a daily-row template already judges it. */
export function cprTemplateFor(campaignName: string, templates: Template[]): Template | null {
  if (templateFor(campaignName, templates)) return null;
  return templates.find((t) => t.metric === CPR_METRIC && usable(t, campaignName)) ?? null;
}

/** One verdict per campaign matching a cost_per_result template that has a Facebook value for the window. */
export function evaluateCpr(rows: RawRow[], templates: Template[], cpr: Map<string, CampaignCpr>, latest: string): Verdict[] {
  const windowFrom = addDays(latest, -(WINDOW - 1));
  const byCampaign = new Map<string, RawRow[]>();
  for (const r of rows) {
    if (r.date_start < windowFrom || r.date_start > latest) continue;
    (byCampaign.get(r.campaign_id) ?? byCampaign.set(r.campaign_id, []).get(r.campaign_id)!).push(r);
  }

  const out: Verdict[] = [];
  for (const [cid, win] of byCampaign) {
    const first = win[0];
    const t = cprTemplateFor(first.campaign_name, templates);
    const fb = cpr.get(cid);
    if (!t || t.green_min == null || t.yellow_min == null || !fb || !(fb.spend > 0)) continue;
    const green = Number(t.green_min), yellow = Number(t.yellow_min);
    const dec = green < 1 ? 3 : green < 10 ? 2 : 0;
    const value = fb.results > 0 && fb.cost_per_result > 0 ? fb.cost_per_result : null;
    const impr = win.reduce((s, r) => s + (+r.impressions || 0), 0);
    const tree: Verdict["tree"] = { name: first.campaign_name, spend: fb.spend, share: 100, res: fb.results, cpr: value, cpm: impr > 0 ? (fb.spend / impr) * 1000 : null, ctr: null, mark: "", sets: [] };
    const deltaPct = value != null ? Math.round(((value - green) / green) * 100) : null;
    const base = {
      id: cid, hotel: first.account_name, hotelId: "act_" + first.account_id, campaign: first.campaign_name,
      template: t.name, templateMetric: t.metric, metric: "Cost per Result", resLabel: "Results", green, yellow, dec,
      windowFrom, windowTo: latest, dataDays: new Set(win.map((r) => r.date_start)).size, spend: fb.spend, res: fb.results, value,
      deltaPct, level: "Ad Set" as const, dates: [], trend: [], band: null, tree,
    };
    if (fb.spend < MIN_SPEND) {
      out.push({ ...base, kind: "ok", sev: "ok", headline: `Spend ${WINDOW} วัน ${money(fb.spend, 0)} น้อยเกินกว่าจะตัดสิน`, action: "", why: "", effect: "", analysis: "" });
      continue;
    }
    const sev: Sev = value == null || !cmp(value, t.yellow_op, yellow) ? "critical"
      : !cmp(value, t.green_op, green) ? "medium" : value <= green * GOOD_MARGIN ? "good" : "ok";
    const kind = sev === "critical" || sev === "medium" ? "issue" : sev === "good" ? "good" : "ok";
    const v = money(value, dec);
    out.push({
      ...base, kind, sev,
      headline: value == null ? `ใช้งบ ${money(fb.spend, 0)} แต่ Facebook ยังไม่นับผลลัพธ์เลยใน ${WINDOW} วัน`
        : kind === "issue" ? `Cost per Result ${v} (เกณฑ์ ≤ ${money(green, dec)})`
        : kind === "good" ? `Cost per Result ${v} ถูกกว่าเกณฑ์ ${Math.abs(deltaPct ?? 0)}%` : `Cost per Result ${v} อยู่ในเกณฑ์`,
      action: kind === "issue" ? "ตรวจ Audience, Placement และ Creative ของ Campaign — กลุ่มเป้าหมายแคบหรือซ้อนกับ Campaign อื่นทำให้ต้นทุนการเข้าถึงสูงขึ้น"
        : kind === "good" ? "พิจารณาเพิ่ม Budget ให้ Campaign นี้" : "",
      why: kind === "ok" ? "" : `Spend ${money(fb.spend, 0)} ได้ผลลัพธ์ ${fb.results.toLocaleString("en-US")} (ตัวเลข Facebook ${WINDOW} วันล่าสุด)`,
      effect: "",
      analysis: `Cost per result จาก Facebook ${WINDOW} วันล่าสุด แบบเดียวกับ Ads Manager และหน้า Portfolio — ไม่มีกราฟรายวันและไม่แยก Ad Set / Ad เพราะผลลัพธ์ (Reach) นับคนไม่ซ้ำ รวมรายวันไม่ได้`,
    });
  }
  return out.sort(bySev);
}

// ── Persistent alerts ──

export type Episode = {
  id?: number; campaign_id: string; account_id: string; metric: string;
  first_seen: string; last_seen: string; times_seen: number; sev: string; value: number | null;
  closed_at: string | null; close_reason: "improved" | "stopped" | null; dirty?: boolean;
};

/**
 * Apply one day's verdicts to the open episodes. Pure — exported for the check.
 * Flagged → open or extend. Not flagged → close: "improved" when the engine
 * judged it within threshold that day, "stopped" otherwise (paused, too little
 * spend to judge, or no longer matching a template).
 */
export function applyDay(open: Map<string, Episode>, created: Episode[], verdicts: Verdict[], day: string) {
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  for (const v of verdicts) {
    if (v.kind !== "issue") continue;
    const ep = open.get(v.id);
    if (ep) Object.assign(ep, { last_seen: day, times_seen: ep.times_seen + 1, sev: v.sev, value: v.value, dirty: true });
    else {
      const fresh: Episode = {
        campaign_id: v.id, account_id: v.hotelId, metric: v.templateMetric, first_seen: day, last_seen: day,
        times_seen: 1, sev: v.sev, value: v.value, closed_at: null, close_reason: null, dirty: true,
      };
      open.set(v.id, fresh);
      created.push(fresh);
    }
  }
  for (const [cid, ep] of open) {
    const v = byId.get(cid);
    if (v?.kind === "issue") continue;
    const improved = v != null && v.value != null && v.value <= v.green;
    Object.assign(ep, { closed_at: day, close_reason: improved ? "improved" : "stopped", dirty: true });
    open.delete(cid);
  }
}


export const SLACK_SORTS = ["severity_age", "age", "newest", "hotel"] as const;
export const SLACK_GROUPS = ["owner", "owner_hotel", "hotel", "none"] as const;
/** Placeholders usable in the per-campaign line format. */
export const SLACK_LINE_VARS = ["hotel", "campaign", "metric", "status", "severity", "days"] as const;

export const SLACK_LABELS_DEFAULT = {
  title: "*สรุปแคมเปญที่ต้องดูแล ข้อมูลวันที่ {date}*", // {date} = data date
  fresh: "พบปัญหาใหม่",
  pending: "ยังไม่ได้แก้",
  noOwner: "ยังไม่มีผู้ดูแล", // keeps an alert visible when nobody holds its account
  empty: "ไม่มีแคมเปญที่ต้องดูแลในวันนี้ :white_check_mark:",
  footer: "ดูรายละเอียดได้ที่ {link}", // {link} = <url|ADSCAN>, or "หน้า ADSCAN" when the site URL is unknown
  line: "{hotel} — {campaign} ({metric} {status}, {severity}, {days})", // one line per campaign
  sections: "split", // "split" = two sections (new / still open) with their headings, "merged" = one list, no section headings
  sectionHeading: "*{section} {count} แคมเปญ*", // heading of each section; {section} = its name above, {count} = number of campaigns
  ownerHeading: "*Account: {owner}*", // owner heading (group "owner" / "owner_hotel")
  hotelHeading: "{n}. {hotel}", // hotel heading under an owner (group "owner_hotel"); {n} = 1, 2, 3 … restarting per owner
  hotelGroup: "*{hotel}*", // hotel heading when grouping by hotel alone (group "hotel"); {n} = 1, 2, 3 … per section
  sort: "severity_age", // one of SLACK_SORTS
  group: "owner", // one of SLACK_GROUPS
};
export type SlackLabels = typeof SLACK_LABELS_DEFAULT;

/** Why a line format can't be used, in Thai for the admin, or null when it is fine. */
export function slackLineError(format: string): string | null {
  if (format.length > 200) return "รูปแบบบรรทัดยาวเกิน 200 ตัวอักษร";
  const unknown = [...format.matchAll(/\{(\w*)\}/g)].map((m) => m[1]).filter((v) => !(SLACK_LINE_VARS as readonly string[]).includes(v));
  if (unknown.length) {
    const hint = unknown.includes("n") ? " ({n} ใช้ได้เฉพาะช่อง “หัวโรงแรม” ไม่ใช่ช่องรูปแบบบรรทัดของแคมเปญ)" : "";
    return `ไม่รู้จักตัวแปร ${unknown.map((v) => `{${v}}`).join(" ")} — ใช้ได้เฉพาะ ${SLACK_LINE_VARS.map((v) => `{${v}}`).join(" ")}${hint}`;
  }
  if (!format.includes("{campaign}")) return "รูปแบบบรรทัดต้องมี {campaign}";
  return null;
}

/** Same for the hotel heading: only {n} and {hotel}, and it must name the hotel. */
export function slackHeadingError(format: string): string | null {
  const unknown = [...format.matchAll(/\{(\w*)\}/g)].map((m) => m[1]).filter((v) => v !== "n" && v !== "hotel");
  if (unknown.length) return `หัวโรงแรมไม่รู้จักตัวแปร ${unknown.map((v) => `{${v}}`).join(" ")} — ใช้ได้เฉพาะ {n} และ {hotel}`;
  if (!format.includes("{hotel}")) return "หัวโรงแรมต้องมี {hotel}";
  return null;
}

/** Fills the placeholders, then tidies punctuation left behind by values that don't apply (e.g. {days} on a new issue). */
export function renderSlackLine(format: string, vars: Partial<Record<(typeof SLACK_LINE_VARS)[number], string>>): string {
  let s = format.replace(/\{(\w+)\}/g, (_, k: string) => (vars as Record<string, string | undefined>)[k] ?? "");
  for (let i = 0; i < 3; i++) {
    s = s.replace(/[ \t]{2,}/g, " ").replace(/,\s*,/g, ",").replace(/\(\s*,\s*/g, "(").replace(/\s*,\s*\)/g, ")")
      .replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s*\(\)/g, "").replace(/\s+,/g, ",")
      .replace(/\[\s+/g, "[").replace(/\s+\]/g, "]").replace(/\s*\[\]/g, "");
  }
  return s.trim();
}

/** Admin-edited wording/options from an untrusted body: known keys only, trimmed, valid, ≤ 200 chars. */
export function cleanSlackLabels(input: unknown): Partial<SlackLabels> {
  const out: Partial<SlackLabels> = {};
  if (!input || typeof input !== "object") return out;
  for (const k of Object.keys(SLACK_LABELS_DEFAULT) as (keyof SlackLabels)[]) {
    const raw = (input as Record<string, unknown>)[k];
    const v = typeof raw === "string" ? raw.trim().slice(0, 200) : "";
    if (!v) continue;
    if (k === "sort" && !(SLACK_SORTS as readonly string[]).includes(v)) continue;
    if (k === "group" && !(SLACK_GROUPS as readonly string[]).includes(v)) continue;
    if (k === "sections" && v !== "split" && v !== "merged") continue;
    if (k === "line" && slackLineError(v)) continue;
    if ((k === "hotelHeading" || k === "hotelGroup") && slackHeadingError(v)) continue;
    if (k === "sectionHeading" && placeholderError(v, ["section", "count"], "section")) continue;
    if (k === "ownerHeading" && placeholderError(v, ["owner"], "owner")) continue;
    out[k] = v;
  }
  return out;
}

const varsOf = (s: string) => [...s.matchAll(/\{(\w*)\}/g)].map((m) => m[1]);
/** Thai reason when `s` uses a placeholder outside `allowed` or lacks the `must` one, else null. */
function placeholderError(s: string, allowed: readonly string[], must?: string): string | null {
  const bad = varsOf(s).filter((v) => !allowed.includes(v));
  if (bad.length) return `ไม่รู้จักตัวแปร ${bad.map((v) => `{${v}}`).join(" ")} — ใช้ได้เฉพาะ ${allowed.map((v) => `{${v}}`).join(" ")}`;
  if (must && !s.includes(`{${must}}`)) return `ต้องมี {${must}}`;
  return null;
}

/**
 * The whole message as one editable text: title, section heading, owner / hotel
 * headings (only the levels the grouping uses), one campaign line, footer.
 * slackTemplateToLabels() reads it back, so what the admin sees is what is stored.
 */
export function slackTemplateFromLabels(labels: Partial<SlackLabels>): string {
  const L = { ...SLACK_LABELS_DEFAULT, ...labels };
  const heads = L.group === "owner_hotel" ? [L.ownerHeading, L.hotelHeading] : L.group === "owner" ? [L.ownerHeading] : L.group === "hotel" ? [L.hotelGroup] : [];
  const section = L.sections === "merged" ? [] : [L.sectionHeading];
  return [L.title, "", ...section, ...(section.length && heads.length ? [""] : []), ...heads, L.line, "", L.footer].join("\n");
}

const KIND_RANK = { section: 0, owner: 1, hotel: 2, campaign: 3 } as const;
const KIND_TH = { section: "หัวหมวด", owner: "หัวผู้ดูแล", hotel: "หัวโรงแรม", campaign: "บรรทัดแคมเปญ" } as const;
type TemplateKind = keyof typeof KIND_RANK;

/**
 * Reads the template text back into labels. Each line is classified by its
 * placeholders ({campaign} → campaign line, {section}/{count} → section heading,
 * {owner} → owner heading, {hotel}/{n} → hotel heading); lines above the first of
 * those are the title, below the last the footer. Grouping follows which
 * heading lines exist. Blank lines are cosmetic.
 */
export function slackTemplateToLabels(text: string): { labels: Partial<SlackLabels>; error: string | null; line?: number } {
  const fail = (error: string, line?: number) => ({ labels: {} as Partial<SlackLabels>, error, line });
  const rows = text.split(/\r?\n/).map((s, i) => ({ s: s.trim(), n: i + 1 })).filter((r) => r.s);
  const kindOf = (s: string): TemplateKind | null => {
    const v = varsOf(s);
    return v.includes("campaign") ? "campaign" : v.includes("section") || v.includes("count") ? "section" : v.includes("owner") ? "owner" : v.includes("hotel") || v.includes("n") ? "hotel" : null;
  };
  const kinds = rows.map((r) => kindOf(r.s));
  const first = kinds.findIndex((k) => k);
  if (first < 0) return fail("ไม่พบบรรทัดโครงสร้าง ต้องมีหัวหมวด ({section}) และบรรทัดแคมเปญ ({campaign})");
  const last = kinds.length - 1 - [...kinds].reverse().findIndex((k) => k);

  const pick: Partial<Record<TemplateKind, string>> = {};
  let prev = -1;
  for (let i = first; i <= last; i++) {
    const k = kinds[i];
    if (!k) return fail(`บรรทัดที่ ${rows[i].n} “${rows[i].s}” ไม่รู้ว่าเป็นส่วนไหน — บรรทัดตรงกลางต้องมี {section} {owner} {hotel} หรือ {campaign}`, rows[i].n);
    if (pick[k]) return fail(`บรรทัดที่ ${rows[i].n}: มี${KIND_TH[k]}ซ้ำ ใส่ได้อย่างละบรรทัด`, rows[i].n);
    if (KIND_RANK[k] < prev) return fail(`บรรทัดที่ ${rows[i].n}: ลำดับต้องเป็น หัวหมวด › หัวผู้ดูแล › หัวโรงแรม › บรรทัดแคมเปญ`, rows[i].n);
    prev = KIND_RANK[k];
    pick[k] = rows[i].s;
  }
  if (!pick.campaign) return fail("ต้องมีบรรทัดแคมเปญที่มี {campaign}");

  const title = rows.slice(0, first).map((r) => r.s).join("\n");
  const footer = rows.slice(last + 1).map((r) => r.s).join("\n");
  const rules: [string, string | undefined, readonly string[], string?][] = [
    ["หัวเรื่อง", title, ["date"]], ["ข้อความท้าย", footer, ["link"]],
    ["หัวหมวด", pick.section, ["section", "count"], "section"], ["หัวผู้ดูแล", pick.owner, ["owner"], "owner"],
    ["หัวโรงแรม", pick.hotel, ["n", "hotel"], "hotel"], ["บรรทัดแคมเปญ", pick.campaign, SLACK_LINE_VARS, "campaign"],
  ];
  for (const [name, s, allowed, must] of rules) {
    const err = s ? placeholderError(s, allowed, must) : null;
    if (err) return fail(`${name}: ${err}`);
  }

  const group = pick.owner && pick.hotel ? "owner_hotel" : pick.owner ? "owner" : pick.hotel ? "hotel" : "none";
  // No section heading line = one merged list (each line's {status} says which kind it is).
  const labels: Partial<SlackLabels> = { group, sections: pick.section ? "split" : "merged", line: pick.campaign };
  if (pick.section) labels.sectionHeading = pick.section;
  if (title) labels.title = title; // a deleted title / footer falls back to the default
  if (footer) labels.footer = footer;
  if (pick.owner) labels.ownerHeading = pick.owner;
  if (pick.hotel) labels[pick.owner ? "hotelHeading" : "hotelGroup"] = pick.hotel;
  return { labels, error: null };
}

const STRUCTURE_KEYS = ["title", "footer", "line", "hotelHeading", "hotelGroup", "group", "sections", "sectionHeading", "ownerHeading"];
/** Admin form → labels. With a `template` it decides the structure; the other fields (section names, no-owner, empty, sort) come from the form. */
export function slackLabelsFromForm(form: unknown): { labels: Partial<SlackLabels>; error: string | null; line?: number } {
  const f = (form && typeof form === "object" ? form : {}) as Record<string, unknown>;
  if (typeof f.template !== "string" || !f.template.trim()) return { labels: cleanSlackLabels(f), error: null };
  const t = slackTemplateToLabels(f.template);
  if (t.error) return t;
  const rest = Object.fromEntries(Object.entries(cleanSlackLabels(f)).filter(([k]) => !STRUCTURE_KEYS.includes(k)));
  return { labels: { ...rest, ...cleanSlackLabels(t.labels) }, error: null };
}

/**
 * The Slack summary after a scan, in plain Thai with each campaign named.
 * Pure (no I/O) so the check can pin the wording. `names` maps campaign_id →
 * hotel + campaign name; `owners` maps a bare account id → the Specialists who
 * look after it, and each section groups by them (or by hotel / not at all,
 * per labels.group); `link` is the ADSCAN URL when the site URL is known.
 */
export function slackSummary(p: {
  day: string; created: Episode[]; touched: Episode[];
  names: Map<string, { hotel: string; campaign: string }>; owners: Map<string, string[]>; link: string | null;
  labels?: Partial<SlackLabels>;
  /** Campaigns with a แก้แล้ว / ไม่แก้ within FOLLOW_DAYS — off "ต้องแก้" on the page, so left out of Slack too. */
  acted?: Set<string>;
}): string {
  const MAX = 30; // per group — Slack stays readable; the rest is on the page
  const L = { ...SLACK_LABELS_DEFAULT, ...p.labels };
  const NO_OWNER = L.noOwner;
  const dayDiff = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
  const thDay = new Date(p.day + "T00:00:00Z").toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const hotelOf = (e: Episode) => p.names.get(e.campaign_id)?.hotel ?? e.account_id;
  const campaignOf = (e: Episode) => p.names.get(e.campaign_id)?.campaign ?? e.campaign_id;
  const sev = (e: Episode) => (e.sev === "critical" ? "เร่งด่วน" : "ควรดู");
  // Every ADSCAN metric (a cost, or Frequency) fails by being too high.
  const METRIC_TH: Record<string, string> = {
    cost_per_message: "ต้นทุนต่อข้อความ", cost_per_like: "ต้นทุนต่อไลก์เพจ", cost_per_engagement: "ต้นทุนต่อ Engagement",
    cost_per_lead: "ต้นทุนต่อ Lead", cost_per_purchase: "ต้นทุนต่อการซื้อ", cost_per_result: "ต้นทุนต่อผลลัพธ์", frequency: "Frequency",
  };
  const metric = (e: Episode) => METRIC_TH[e.metric] ?? e.metric;

  const bySeverity = (a: Episode, b: Episode) => (a.sev === b.sev ? a.first_seen.localeCompare(b.first_seen) : a.sev === "critical" ? -1 : 1);
  const SORTS: Record<string, (a: Episode, b: Episode) => number> = {
    severity_age: bySeverity,
    age: (a, b) => a.first_seen.localeCompare(b.first_seen),
    newest: (a, b) => b.first_seen.localeCompare(a.first_seen),
    hotel: (a, b) => hotelOf(a).localeCompare(hotelOf(b), "th") || campaignOf(a).localeCompare(campaignOf(b), "th"),
  };
  const order = SORTS[L.sort] ?? bySeverity;

  type Vars = Parameters<typeof renderSlackLine>[1];
  const list = (title: string | null, eps: Episode[], vars: (e: Episode) => Vars) => {
    if (!eps.length) return [];
    // Owner grouping: shared accounts list under each owner; the header still counts campaigns once.
    const groups = new Map<string, Episode[]>();
    for (const e of [...eps].sort(order)) {
      const keys = L.group === "hotel" ? [hotelOf(e)] : L.group === "none" ? [""] : p.owners.get(e.account_id.replace(/^act_/, "")) ?? [NO_OWNER];
      for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), e]);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === NO_OWNER ? 1 : b === NO_OWNER ? -1 : a.localeCompare(b, "th")));
    const row = (e: Episode) => `• ${renderSlackLine(L.line, { hotel: hotelOf(e), campaign: campaignOf(e), ...vars(e) })}`;
    const ownerHead = (who: string) => L.ownerHeading.replaceAll("{owner}", who);
    const inner = keys.flatMap((k, ki) => {
      const mine = groups.get(k)!;
      const more = mine.length > MAX ? [`และอีก ${mine.length - MAX} แคมเปญ`] : [];
      if (L.group === "none") return [...mine.slice(0, MAX).map(row), ...more];
      if (L.group === "owner_hotel") {
        // Hotels numbered 1., 2. … in the order of their first (top-sorted) campaign, restarting per owner.
        const byHotel = new Map<string, Episode[]>();
        for (const e of mine.slice(0, MAX)) byHotel.set(hotelOf(e), [...(byHotel.get(hotelOf(e)) ?? []), e]);
        return [ownerHead(k), ...[...byHotel].flatMap(([hotel, es], i) => [...(i ? [""] : []), L.hotelHeading.replaceAll("{n}", String(i + 1)).replaceAll("{hotel}", hotel), ...es.map(row)]), ...more].flatMap((l, i) => (i === 0 ? ["", l] : [l]));
      }
      const head = L.group === "hotel" ? L.hotelGroup.replaceAll("{n}", String(ki + 1)).replaceAll("{hotel}", k) : ownerHead(k);
      return ["", head, ...mine.slice(0, MAX).map(row), ...more];
    });
    if (title === null) return L.group === "none" ? ["", ...inner] : inner; // merged: no section heading
    return ["", L.sectionHeading.replaceAll("{section}", title).replaceAll("{count}", String(eps.length)), ...inner];
  };

  // Slack carries only red (critical) campaigns nobody has answered in the last FOLLOW_DAYS days —
  // the same list as "ต้องแก้" on the page. Yellow, recovered and stopped campaigns stay off Slack.
  const due = (e: Episode) => e.closed_at == null && e.sev === "critical" && !p.acted?.has(e.campaign_id);
  const isNew = (e: Episode) => e.first_seen === p.day;
  const fresh = p.created.filter((e) => due(e) && isNew(e));
  const pending = [...p.touched, ...p.created].filter((e) => due(e) && !isNew(e));

  // What each kind of campaign shows in the line placeholders.
  const sections: [string, Episode[], (e: Episode) => Vars][] = [
    [L.fresh, fresh, (e) => ({ metric: metric(e), status: "สูงเกินเกณฑ์", severity: sev(e) })],
    [L.pending, pending, (e) => ({ metric: metric(e), status: "สูงเกินเกณฑ์", severity: sev(e), days: `ค้างมา ${dayDiff(e.first_seen, p.day) + 1} วัน` })],
  ];
  const varsFor = new Map<Episode, (e: Episode) => Vars>(sections.flatMap(([, eps, v]) => eps.map((e): [Episode, (e: Episode) => Vars] => [e, v])));
  const lines = [
    L.title.replaceAll("{date}", thDay),
    ...(L.sections === "merged"
      ? list(null, sections.flatMap(([, eps]) => eps), (e) => varsFor.get(e)!(e))
      : sections.flatMap(([title, eps, vars]) => list(title, eps, vars))),
  ];
  if (!fresh.length && !pending.length) lines.push("", L.empty);
  lines.push("", L.footer.replaceAll("{link}", p.link ? `<${p.link}|ADSCAN>` : "หน้า ADSCAN"));
  return lines.join("\n");
}

/** Active accounts with no spend on the data date (e.g. not topped up). lastSpend = newest date with spend in the lookback, null = none. */
export function idleSection(day: string, idle: { name: string; lastSpend: string | null }[], lookbackDays: number): string[] {
  if (!idle.length) return [];
  const dayTh = new Date(day + "T00:00:00Z").toLocaleDateString("th-TH", { day: "numeric", month: "short", timeZone: "UTC" });
  const stopped = (d: string) => Math.round((Date.parse(day) - Date.parse(d)) / 864e5);
  // Recently stopped first (likely not topped up), then the long dormant ones; every account is named.
  const recent = idle.filter((a) => a.lastSpend).sort((a, b) => a.lastSpend!.localeCompare(b.lastSpend!) * -1 || a.name.localeCompare(b.name, "th"));
  const dormant = idle.filter((a) => !a.lastSpend).sort((a, b) => a.name.localeCompare(b.name, "th"));
  return [
    "", `:red_circle: *Account ไม่มี Spend วันที่ ${dayTh} (${idle.length})*`,
    ...recent.map((a) => `• ${a.name} — หยุดมา ${stopped(a.lastSpend!)} วัน`),
    ...dormant.map((a) => `• ${a.name} — หยุดมาเกิน ${lookbackDays} วัน`),
  ];
}

/* ── Per-account spend summary appended to the daily Slack message ── */

export type SpendAccount = { platform: "facebook" | "tiktok"; id: string; name: string; leadKeyword: string };
/** One account's numbers: `day` = the data date, `mtd` = 1st of its month to the data date. null day = no rows synced for it. */
export type SpendBlock = {
  account: SpendAccount;
  day: { campaigns: number; spend: number; leadSpend: number; leads: number; leadCampaigns: { name: string; leads: number; spend: number }[] } | null;
  mtd: { spend: number; leadSpend: number; leads: number };
};
export const SPEND_ACCOUNTS_MAX = 20;

/** Admin input → valid accounts only: known platform, numeric id (act_ dropped), name ≤ 60, keyword ≤ 40, no duplicates. */
export function cleanSpendAccounts(input: unknown): SpendAccount[] {
  if (!Array.isArray(input)) return [];
  const out: SpendAccount[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const platform = r.platform === "tiktok" ? "tiktok" : r.platform === "facebook" ? "facebook" : null;
    const id = String(r.id ?? "").trim().replace(/^act_/, "");
    if (!platform || !/^\d{5,25}$/.test(id) || out.some((a) => a.platform === platform && a.id === id)) continue;
    const name = String(r.name ?? "").trim().slice(0, 60) || id;
    const leadKeyword = platform === "facebook" ? String(r.leadKeyword ?? "").trim().slice(0, 40) : "";
    out.push({ platform, id, name, leadKeyword });
    if (out.length === SPEND_ACCOUNTS_MAX) break;
  }
  return out;
}

/** Campaign name counts as a lead campaign: contains the keyword, case ignored. Empty keyword = no lead lines. */
export const isLeadCampaign = (name: string, keyword: string) => !!keyword && name.toLowerCase().includes(keyword.toLowerCase());

/** Slack lines for the accounts in the fixed B2B layout, after a divider; empty when none are set. */
export function spendSection(day: string, blocks: SpendBlock[]): string[] {
  if (!blocks.length) return [];
  const d = new Date(day + "T00:00:00Z");
  const dayTh = d.toLocaleDateString("th-TH", { day: "numeric", month: "short", timeZone: "UTC" });
  const mtd = `${d.getUTCDate() === 1 ? "1" : `1-${d.getUTCDate()}`} ${d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })}`;
  const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const num = (n: number) => n.toLocaleString("en-US");
  const out = ["", "______________________________________", `*สรุปยอดโฆษณา B2B วันที่ ${dayTh}*`];
  for (const b of blocks) {
    const a = b.account, tiktok = a.platform === "tiktok";
    // Platform name alone; the account name is added only when two accounts share a platform.
    const shared = blocks.filter((x) => x.account.platform === a.platform).length > 1;
    const v = (f: (x: NonNullable<SpendBlock["day"]>) => string) => (b.day ? f(b.day) : "–");
    out.push("", `${tiktok ? ":black_circle: Tiktok Ads" : ":large_blue_circle: META Ads"}${shared ? ` · ${a.name}` : ""}`);
    if (!b.day) out.push(`ยังไม่มีข้อมูลของวันที่ ${dayTh}`);
    out.push(`จำนวนแคมเปญ : ${v((x) => num(x.campaigns))}`);
    if (tiktok) out.push(`Spend : ${v((x) => money(x.spend))}`, `Total Spend ${mtd} : ${money(b.mtd.spend)}`);
    else {
      if (a.leadKeyword) out.push(`จำนวนลีด : ${v((x) => num(x.leads))}`, `Spend Camp Lead : ${v((x) => money(x.leadSpend))}`);
      else out.push(`Spend : ${v((x) => money(x.spend))}`);
      out.push("", ...(a.leadKeyword ? [`Total Lead ${mtd} : ${num(b.mtd.leads)}`] : []), `Total Spend ${mtd} : ${money(b.mtd.spend)}`);
    }
    out.push("________________");
  }
  return out;
}

/** Sums daily rows (any level: ad / campaign) into a block. A campaign "runs" on `day` when it spent there. */
export function spendBlock(account: SpendAccount, day: string, rows: { date: string; campaign: string; campaignId: string; spend: number; leads: number }[]): SpendBlock {
  const mtd = { spend: 0, leadSpend: 0, leads: 0 };
  const today = { campaigns: 0, spend: 0, leadSpend: 0, leads: 0, leadCampaigns: [] as { name: string; leads: number; spend: number }[] };
  const leadCamps = new Map<string, { name: string; leads: number; spend: number }>();
  const running = new Set<string>();
  let seen = false;
  for (const r of rows) {
    const lead = isLeadCampaign(r.campaign, account.leadKeyword);
    mtd.spend += r.spend;
    if (lead) { mtd.leadSpend += r.spend; mtd.leads += r.leads; }
    if (r.date !== day) continue;
    seen = true;
    today.spend += r.spend;
    if (lead) {
      today.leadSpend += r.spend;
      today.leads += r.leads;
      const c = leadCamps.get(r.campaignId || r.campaign) ?? { name: r.campaign, leads: 0, spend: 0 };
      c.leads += r.leads;
      c.spend += r.spend;
      leadCamps.set(r.campaignId || r.campaign, c);
    }
    if (r.spend > 0) running.add(r.campaignId || r.campaign);
  }
  today.campaigns = running.size;
  // LEAD campaigns that spent or brought a lead on the data date, biggest spend first.
  today.leadCampaigns = [...leadCamps.values()].filter((c) => c.spend > 0 || c.leads > 0).sort((x, y) => y.spend - x.spend);
  return { account, day: seen ? today : null, mtd };
}
