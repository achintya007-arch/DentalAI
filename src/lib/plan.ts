import type { Prisma } from "@prisma/client";

// ----------------------------------------------------------------------------
// Subscription / trial gating. Single source of truth for whether a clinic may
// use the paid product (AI receptionist, follow-ups, reminders, reports).
// ----------------------------------------------------------------------------

export type ClinicPlanFields = {
  isActive: boolean;
  plan: "TRIAL" | "STARTER" | "PRO";
  trialEndsAt: Date | null;
  paidUntil: Date | null;
};

/** Days a paid clinic keeps working after `paidUntil`, so a late renewal isn't an outage. */
export const GRACE_DAYS = 3;
const DAY_MS = 86_400_000;

/** True if the clinic may use the AI receptionist / automations right now. */
export function clinicCanUseAI(clinic: ClinicPlanFields, now = new Date()): boolean {
  if (!clinic.isActive) return false;
  if (clinic.plan === "TRIAL") {
    return clinic.trialEndsAt !== null && clinic.trialEndsAt.getTime() > now.getTime();
  }
  // paidUntil null on a paid plan = activated by hand with no expiry.
  return clinic.paidUntil === null || clinic.paidUntil.getTime() + GRACE_DAYS * DAY_MS > now.getTime();
}

/** The same rule as `clinicCanUseAI`, as a database filter for the cron jobs. */
export function entitledClinicWhere(now = new Date()): Prisma.ClinicWhereInput {
  return {
    isActive: true,
    OR: [
      { plan: "TRIAL", trialEndsAt: { gt: now } },
      { plan: { not: "TRIAL" }, paidUntil: null },
      { plan: { not: "TRIAL" }, paidUntil: { gt: new Date(now.getTime() - GRACE_DAYS * DAY_MS) } },
    ],
  };
}

/** Days left in trial (0 if expired or not on trial). */
export function trialDaysLeft(clinic: ClinicPlanFields, now = new Date()): number {
  if (clinic.plan !== "TRIAL" || !clinic.trialEndsAt) return 0;
  return Math.max(0, Math.ceil((clinic.trialEndsAt.getTime() - now.getTime()) / DAY_MS));
}
