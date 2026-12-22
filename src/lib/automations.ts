import { prisma } from "@/lib/prisma";
import { getWhatsApp } from "@/lib/whatsapp";
import { render, type TemplateKey } from "@/lib/whatsapp/templates";
import { entitledClinicWhere } from "@/lib/plan";
import { hasMarketingConsent } from "@/lib/scheduling";
import { ACTIVE_STATUSES } from "@/lib/booking";
import type { FollowUpStage, ReminderKind } from "@prisma/client";

// ----------------------------------------------------------------------------
// Cron-driven processors. Called by /api/cron/*. Each picks up PENDING rows
// that are now due, sends a WhatsApp message, and marks them SENT.
//
// Compliance: scheduled sends are business-initiated and can never assume the
// 24h customer-service window is open, so they ALWAYS use pre-approved
// templates (sendTemplate), never free-form text. Leads that opted out (STOP)
// are skipped and their automations cancelled.
//
// Concurrency: each row is atomically CLAIMED (conditional PENDING->SENT
// update) before sending, so overlapping runs / retries can't double-message.
//
// Failures: a failed send goes back to PENDING and is retried with a growing
// delay, up to MAX_ATTEMPTS, then stays FAILED.
//
// Entitlement: rows of clinics whose trial or plan has lapsed are left alone,
// and cancelled as stale if the clinic comes back later.
// ----------------------------------------------------------------------------

const FOLLOWUP_TEMPLATE: Record<FollowUpStage, TemplateKey> = {
  DAY_1: "followup_day1",
  DAY_3: "followup_day3",
  DAY_7: "followup_day7",
};

const REMINDER_TEMPLATE: Record<ReminderKind, TemplateKey> = {
  HOURS_24: "reminder_24h",
  HOURS_2: "reminder_2h",
};

export const MAX_ATTEMPTS = 4;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// A follow-up this overdue (cron outage, lapsed plan) no longer makes sense.
const FOLLOWUP_STALE_MS = 2 * DAY_MS;

/** What to write to a row after its `attempts`-th failed send. */
export function afterFailure(attempts: number, now: Date) {
  return attempts >= MAX_ATTEMPTS
    ? { status: "FAILED" as const, sentAt: null, attempts }
    : {
        status: "PENDING" as const,
        sentAt: null,
        attempts,
        // 10, 20, 30 minutes
        scheduledFor: new Date(now.getTime() + attempts * 10 * 60 * 1000),
      };
}

/** The 24h reminder says "tomorrow", so it must not go out close to the visit. */
export function reminderIsStale(kind: ReminderKind, scheduledAt: Date, now: Date): boolean {
  const untilVisit = scheduledAt.getTime() - now.getTime();
  return kind === "HOURS_24" ? untilVisit < 12 * HOUR_MS : untilVisit <= 0;
}

export async function processFollowUps(now = new Date()): Promise<number> {
  const due = await prisma.followUp.findMany({
    where: {
      status: "PENDING",
      scheduledFor: { lte: now },
      clinic: { ...entitledClinicWhere(now), settings: { followUpsEnabled: true } },
    },
    include: {
      lead: {
        include: {
          appointments: { where: { status: { in: ACTIVE_STATUSES }, scheduledAt: { gt: now } }, take: 1 },
        },
      },
      clinic: true,
    },
    orderBy: { scheduledFor: "asc" },
    take: 100,
  });

  const wa = getWhatsApp();
  let sent = 0;

  for (const f of due) {
    const skip =
      f.lead.status === "BOOKED" ||
      f.lead.status === "LOST" ||
      f.lead.appointments.length > 0 ||
      !hasMarketingConsent(f.lead) ||
      now.getTime() - f.scheduledFor.getTime() > FOLLOWUP_STALE_MS;
    if (skip) {
      await prisma.followUp.updateMany({
        where: { id: f.id, status: "PENDING" },
        data: { status: "CANCELLED" },
      });
      continue;
    }
    // Atomically claim: only one worker can flip PENDING -> SENT.
    const claim = await prisma.followUp.updateMany({
      where: { id: f.id, status: "PENDING" },
      data: { status: "SENT", sentAt: now },
    });
    if (claim.count !== 1) continue;

    const template = FOLLOWUP_TEMPLATE[f.stage];
    const params =
      f.stage === "DAY_3"
        ? [f.lead.name ?? "there", f.lead.treatmentInterest ?? "your treatment", f.clinic.name]
        : [f.lead.name ?? "there", f.clinic.name];

    const res = await wa.sendTemplate({
      to: f.lead.phone,
      template,
      params,
      bodyPreview: render(template, params),
    });
    if (!res.ok) {
      console.error(`[automations] follow-up ${f.id} failed: ${res.error}`);
      await prisma.followUp.update({ where: { id: f.id }, data: afterFailure(f.attempts + 1, now) });
      continue;
    }
    if (f.stage === "DAY_7") {
      await prisma.lead.update({ where: { id: f.leadId }, data: { status: "LOST" } });
    }
    sent++;
  }
  return sent;
}

export async function processReminders(now = new Date()): Promise<number> {
  const due = await prisma.reminder.findMany({
    where: {
      status: "PENDING",
      scheduledFor: { lte: now },
      clinic: { ...entitledClinicWhere(now), settings: { remindersEnabled: true } },
    },
    include: { appointment: { include: { lead: true } }, clinic: true },
    orderBy: { scheduledFor: "asc" },
    take: 100,
  });

  const wa = getWhatsApp();
  let sent = 0;

  for (const r of due) {
    // Finished/cancelled visit, opted-out patient, or too late to be useful.
    if (
      !ACTIVE_STATUSES.includes(r.appointment.status) ||
      r.appointment.lead.optOutAt ||
      reminderIsStale(r.kind, r.appointment.scheduledAt, now)
    ) {
      await prisma.reminder.updateMany({
        where: { id: r.id, status: "PENDING" },
        data: { status: "CANCELLED" },
      });
      continue;
    }
    // Atomically claim before sending.
    const claim = await prisma.reminder.updateMany({
      where: { id: r.id, status: "PENDING" },
      data: { status: "SENT", sentAt: now },
    });
    if (claim.count !== 1) continue;

    const time = r.appointment.scheduledAt.toLocaleString("en-IN", {
      timeZone: r.clinic.timezone,
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    const template = REMINDER_TEMPLATE[r.kind];
    const params = [r.appointment.patientName, r.clinic.name, time];

    const res = await wa.sendTemplate({
      to: r.appointment.phone,
      template,
      params,
      bodyPreview: render(template, params),
    });
    if (!res.ok) {
      console.error(`[automations] reminder ${r.id} failed: ${res.error}`);
      await prisma.reminder.update({ where: { id: r.id }, data: afterFailure(r.attempts + 1, now) });
      continue;
    }
    sent++;
  }
  return sent;
}

// ----------------------------------------------------------------------------
// Monday owner report — the retention hook. Sends each active clinic's last-7-
// day numbers to the owner's WhatsApp (ClinicSettings.ownerPhone, opt-in by
// virtue of being configured by the owner themself).
// ----------------------------------------------------------------------------

export async function processWeeklyReports(now = new Date()): Promise<number> {
  const clinics = await prisma.clinic.findMany({
    where: { ...entitledClinicWhere(now), settings: { ownerPhone: { not: "" } } },
    include: { settings: true },
  });

  const wa = getWhatsApp();
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const weekAhead = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  let sent = 0;

  for (const clinic of clinics) {
    const ownerPhone = clinic.settings?.ownerPhone;
    if (!ownerPhone) continue;

    // Claim this week's report, so a repeated or overlapping run can't resend it.
    const previous = clinic.settings?.lastWeeklyReportAt ?? null;
    const claim = await prisma.clinicSettings.updateMany({
      where: {
        clinicId: clinic.id,
        OR: [{ lastWeeklyReportAt: null }, { lastWeeklyReportAt: { lt: new Date(now.getTime() - 6 * DAY_MS) } }],
      },
      data: { lastWeeklyReportAt: now },
    });
    if (claim.count !== 1) continue;

    const [inquiries, booked, upcoming] = await Promise.all([
      prisma.lead.count({ where: { clinicId: clinic.id, createdAt: { gte: since } } }),
      prisma.appointment.count({ where: { clinicId: clinic.id, createdAt: { gte: since } } }),
      prisma.appointment.count({
        where: {
          clinicId: clinic.id,
          scheduledAt: { gte: now, lte: weekAhead },
          status: { in: ["REQUESTED", "CONFIRMED"] },
        },
      }),
    ]);

    const params = [clinic.name, String(inquiries), String(booked), String(upcoming)];
    const res = await wa.sendTemplate({
      to: ownerPhone,
      template: "weekly_report",
      params,
      bodyPreview: render("weekly_report", params),
    });
    if (res.ok) {
      sent++;
    } else {
      console.error(`[automations] weekly report for ${clinic.id} failed: ${res.error}`);
      // Release the claim so re-running the job retries it.
      await prisma.clinicSettings.update({
        where: { clinicId: clinic.id },
        data: { lastWeeklyReportAt: previous },
      });
    }
  }
  return sent;
}
