import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { applyPayment } from "@/lib/billing";

// ----------------------------------------------------------------------------
// Razorpay webhook — the trial→paid switch. Create a Payment Link in the
// Razorpay dashboard with `notes.clinicId = <clinic id>` (or reference_id set
// to the clinic id) and point the webhook at this route with the
// `payment_link.paid` event enabled. The amount paid decides the plan and how
// long it lasts (see PRICES in src/lib/billing.ts). Payments that match no
// price are recorded with applied=false for a human to sort out.
// ----------------------------------------------------------------------------

function verifySignature(rawBody: string, signature: string | null): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false; // fail closed
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  if (!verifySignature(rawBody, req.headers.get("x-razorpay-signature"))) {
    return new NextResponse("Invalid signature", { status: 401 });
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (event?.event !== "payment_link.paid" && event?.event !== "payment.captured") {
    return NextResponse.json({ received: true, ignored: event?.event ?? "unknown" });
  }

  const link = event?.payload?.payment_link?.entity;
  const payment = event?.payload?.payment?.entity;
  const clinicId: string | undefined =
    link?.notes?.clinicId || link?.reference_id || payment?.notes?.clinicId;

  // 200 on these: a retry can't fix them, and the payment is in the Razorpay dashboard.
  if (!clinicId || !payment?.id || typeof payment.amount !== "number") {
    console.error("[billing] payment received without a clinicId or payment details", payment?.id);
    return NextResponse.json({ received: true, outcome: "unmatched" });
  }

  // A database error throws -> 500 -> Razorpay retries; retries are idempotent.
  const outcome = await applyPayment({
    paymentId: payment.id,
    clinicId,
    amountPaise: payment.amount,
    currency: payment.currency ?? "INR",
  });
  if (outcome === "needs_review" || outcome === "unknown_clinic") {
    console.error(`[billing] payment ${payment.id} for clinic ${clinicId} NOT applied: ${outcome}`);
  }
  return NextResponse.json({ received: true, outcome });
}
