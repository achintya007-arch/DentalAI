import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// ----------------------------------------------------------------------------
// Turns a confirmed Razorpay payment into paid time. The amount paid decides
// the plan, so a payment can only ever buy what it covers. Keep this table in
// step with the pricing on the landing page. Amounts are in paise.
// ----------------------------------------------------------------------------

export type Purchase = { plan: "STARTER" | "PRO"; months: number };

export const PRICES: Record<number, Purchase> = {
  99_900: { plan: "STARTER", months: 1 }, // ₹999 design-partner price
  249_900: { plan: "STARTER", months: 1 }, // ₹2,499
  1_798_800: { plan: "STARTER", months: 12 }, // ₹1,499 x 12, billed annually
  499_900: { plan: "PRO", months: 1 }, // ₹4,999
};

export function purchaseFor(amountPaise: number, currency: string): Purchase | null {
  if (currency !== "INR") return null;
  return PRICES[amountPaise] ?? null;
}

/** Add calendar months, clamping to month end (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

export type PaymentOutcome = "applied" | "duplicate" | "needs_review" | "unknown_clinic";

export async function applyPayment(
  p: { paymentId: string; clinicId: string; amountPaise: number; currency: string },
  now = new Date()
): Promise<PaymentOutcome> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Lock the clinic row so two payments landing together both count.
      await tx.$executeRaw`SELECT 1 FROM "Clinic" WHERE "id" = ${p.clinicId} FOR UPDATE`;
      const clinic = await tx.clinic.findUnique({ where: { id: p.clinicId } });
      if (!clinic) return "unknown_clinic";
      if (await tx.payment.findUnique({ where: { id: p.paymentId } })) return "duplicate";

      const purchase = purchaseFor(p.amountPaise, p.currency);
      const onActivePro =
        clinic.plan === "PRO" && (clinic.paidUntil === null || clinic.paidUntil.getTime() > now.getTime());

      let note = "";
      if (!purchase) note = `amount ${p.amountPaise} ${p.currency} matches no plan`;
      else if (onActivePro && purchase.plan !== "PRO") note = "Starter payment on an active Pro plan";

      await tx.payment.create({
        data: {
          id: p.paymentId,
          clinicId: clinic.id,
          amountPaise: p.amountPaise,
          plan: purchase?.plan,
          months: purchase?.months ?? 0,
          applied: note === "",
          note,
        },
      });
      if (note || !purchase) return "needs_review";

      // Paying early never loses time: extend from the end of the current period.
      const currentEnd = clinic.plan === "TRIAL" ? clinic.trialEndsAt : clinic.paidUntil;
      const from = currentEnd && currentEnd.getTime() > now.getTime() ? currentEnd : now;
      await tx.clinic.update({
        where: { id: clinic.id },
        data: { plan: purchase.plan, isActive: true, paidUntil: addMonths(from, purchase.months) },
      });
      return "applied";
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return "duplicate";
    throw err;
  }
}
