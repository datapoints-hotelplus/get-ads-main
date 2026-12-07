import { NextRequest, NextResponse } from "next/server";
import { WEBHOOK_PREFIX, getSlackLabels, getSlackSettings, getSpendAccounts, postToSlack, saveSlackLabels, saveSlackSettings, saveSpendAccounts } from "@/lib/adscanSlack";
import { SLACK_LABELS_DEFAULT, cleanSpendAccounts, slackLabelsFromForm, slackTemplateFromLabels } from "@/lib/adscan";
import { getSupabase } from "@/lib/supabase";
import { previewSummary, sendLatestSummaryNow } from "@/lib/adscanScan";
import { logAccess } from "@/lib/accessLog";

export const dynamic = "force-dynamic";

const mask = (u: string) => `${WEBHOOK_PREFIX}…${u.slice(-4)}`;

async function status() {
  const s = await getSlackSettings();
  const saved = await getSlackLabels();
  return {
    enabled: s.enabled, hasUrl: !!s.url, urlMasked: s.url ? mask(s.url) : null,
    labels: { ...SLACK_LABELS_DEFAULT, ...saved }, labelDefaults: SLACK_LABELS_DEFAULT,
    template: slackTemplateFromLabels(saved), // the whole message as the one editable text
    spendAccounts: await getSpendAccounts(),
  };
}

/** Accounts the admin can pick for the spend summary: Facebook pages synced, TikTok advertisers connected. */
async function accountOptions() {
  const sb = getSupabase();
  const [fb, tt] = await Promise.all([
    sb.from("ads_allpage").select("account_id,account_name").order("account_name"),
    sb.from("tiktok_advertisers").select("advertiser_id,advertiser_name").order("advertiser_name"),
  ]);
  return [
    ...(fb.data ?? []).map((r) => ({ platform: "facebook", id: String(r.account_id).replace(/^act_/, ""), name: String(r.account_name ?? r.account_id) })),
    ...(tt.data ?? []).map((r) => ({ platform: "tiktok", id: String(r.advertiser_id), name: String(r.advertiser_name ?? r.advertiser_id) })),
  ];
}

/** GET /api/admin/adscan-settings — Slack status + message wording. Never returns the full webhook URL. Admin only (proxy). */
export async function GET() {
  return NextResponse.json({ ...(await status()), accountOptions: await accountOptions() });
}

/**
 * POST /api/admin/adscan-settings
 *   { url?: string, enabled?: boolean }  → save
 *   { labels: { template, fresh, … } }   → save the message ({} = back to defaults); `template` is the whole message as text
 *   { previewLabels: {...}, spendAccounts? } → the message built from live data with that wording (and those accounts); sends and saves nothing
 *   { action: "test" }                   → post a short test message to the saved webhook
 *   { action: "summary" }                → post the newest scanned date's summary now (even if already sent today)
 *   { spendAccounts: [...] }             → save the accounts summed at the end of the message ([] = none)
 * Every save is written to ads_user_access_logs (who, IP, when) — shown on /admin/logs.
 */
export async function POST(req: NextRequest) {
  const b = (await req.json().catch(() => ({}))) as { url?: string; enabled?: boolean; labels?: unknown; previewLabels?: unknown; spendAccounts?: unknown; action?: string };
  try {
    if (b.action === "test" || b.action === "summary") {
      await logAccess(req, b.action === "test" ? "adscan_slack_test" : "adscan_slack_summary");
      const s = await getSlackSettings();
      if (!s.url) return NextResponse.json({ error: "ยังไม่ได้บันทึก Webhook URL" }, { status: 400 });
      if (b.action === "test") {
        await postToSlack(s.url, "ทดสอบการแจ้งเตือนจาก ADSCAN ถ้าเห็นข้อความนี้ แปลว่าเชื่อมต่อกับ channel นี้เรียบร้อยแล้ว");
        return NextResponse.json({ ok: true });
      }
      return NextResponse.json({ ok: true, day: await sendLatestSummaryNow() });
    }
    if (b.spendAccounts !== undefined && b.previewLabels === undefined) {
      await logAccess(req, "adscan_slack_spend_save");
      await saveSpendAccounts(cleanSpendAccounts(b.spendAccounts));
      return NextResponse.json(await status());
    }
    if (b.previewLabels !== undefined || b.labels !== undefined) {
      // Say why a bad template is refused (line number + reason) instead of silently using defaults.
      const { labels, error, line } = slackLabelsFromForm(b.previewLabels ?? b.labels);
      if (error) return NextResponse.json({ error, line }, { status: 400 });
      if (b.previewLabels !== undefined) {
        const text = await previewSummary(labels, b.spendAccounts === undefined ? undefined : cleanSpendAccounts(b.spendAccounts));
        return NextResponse.json({ text: text ?? "ยังไม่มีข้อมูลที่ตรวจแล้ว จึงยังสร้างตัวอย่างไม่ได้" });
      }
      await logAccess(req, "adscan_slack_labels_save");
      await saveSlackLabels(labels);
      return NextResponse.json(await status());
    }
    // Logged before acting so a click that then fails still shows who pressed it.
    await logAccess(req,
      b.url !== undefined ? "adscan_slack_save_url"
      : b.enabled === true ? "adscan_slack_enable"
      : b.enabled === false ? "adscan_slack_disable" : "adscan_slack_save");
    let url: string | undefined;
    if (b.url !== undefined) {
      url = b.url.trim();
      if (url && !url.startsWith(WEBHOOK_PREFIX)) {
        return NextResponse.json({ error: `Webhook URL ต้องขึ้นต้นด้วย ${WEBHOOK_PREFIX}` }, { status: 400 });
      }
    }
    await saveSlackSettings({ url, enabled: typeof b.enabled === "boolean" ? b.enabled : undefined });
    return NextResponse.json(await status());
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
