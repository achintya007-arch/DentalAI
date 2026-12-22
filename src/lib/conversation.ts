import { prisma } from "@/lib/prisma";
import { getWhatsApp, type InboundMessage } from "@/lib/whatsapp";
import { runReceptionist, type ChatTurn, type ClinicContext } from "@/lib/ai/receptionist";
import { scheduleFollowUps, cancelFollowUps, scheduleReminders } from "@/lib/scheduling";
import { clinicCanUseAI } from "@/lib/plan";
import { parseSlot, isValidFutureSlot } from "@/lib/datetime";
import { isStopMessage, isStartMessage } from "@/lib/whatsapp/window";
import { bookForPatient, ACTIVE_STATUSES } from "@/lib/booking";

// ----------------------------------------------------------------------------
// The heart of the product. Handles one inbound WhatsApp message end-to-end:
//   find clinic -> upsert lead + conversation -> store inbound -> run AI ->
//   optionally create appointment -> send + store reply -> (re)schedule autos.
// ----------------------------------------------------------------------------

const MAX_HISTORY = 12; // recent turns sent to the model

// Hard ceiling on AI-generated replies per clinic per rolling 24h. A cost
// circuit-breaker: even a legitimate-but-runaway loop can't produce an
// unbounded OpenAI / WhatsApp bill. Tune per plan via AI_DAILY_CAP.
const AI_DAILY_CAP = Number(process.env.AI_DAILY_CAP ?? 2000);

export async function handleInbound(msg: InboundMessage): Promise<void> {
  // 1. Route to the clinic that owns the destination WhatsApp number.
  const clinic = await prisma.clinic.findFirst({
    where: { whatsappNumber: msg.to, isActive: true },
    include: { settings: true },
  });
  if (!clinic) {
    console.warn(`[conversation] no active clinic for number ${msg.to}`);
    return;
  }

  // 2. Idempotency: skip if we've already stored this provider message id.
  if (msg.externalId) {
    const existing = await prisma.message.findUnique({ where: { externalId: msg.externalId } });
    if (existing) return;
  }

  // 3. Upsert the lead (one per phone per clinic) and its conversation.
  let lead = await prisma.lead.upsert({
    where: { clinicId_phone: { clinicId: clinic.id, phone: msg.from } },
    update: { lastContactAt: new Date() },
    create: {
      clinicId: clinic.id,
      phone: msg.from,
      status: "ENGAGED",
      source: "WHATSAPP",
      lastContactAt: new Date(),
    },
  });

  // Appointments they still hold. The look-back covers "running late" and
  // "thank you" messages around the visit itself.
  const activeAppointments = await prisma.appointment.findMany({
    where: {
      leadId: lead.id,
      status: { in: ACTIVE_STATUSES },
      scheduledAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    },
    orderBy: { scheduledAt: "asc" },
  });
  // Staff can also mark a lead BOOKED by hand without creating an appointment.
  const bookedByHand =
    lead.status === "BOOKED" && (await prisma.appointment.count({ where: { leadId: lead.id } })) === 0;
  const isBooked = activeAppointments.length > 0 || bookedByHand;

  // A new message revives a cold lead, but must never un-book a booked patient.
  const nextStatus = isBooked
    ? "BOOKED"
    : ["NEW", "LOST", "BOOKED"].includes(lead.status)
      ? "ENGAGED"
      : lead.status;
  if (nextStatus !== lead.status) {
    lead = await prisma.lead.update({ where: { id: lead.id }, data: { status: nextStatus } });
  }

  const conversation = await prisma.conversation.upsert({
    where: { leadId: lead.id },
    update: {},
    create: { clinicId: clinic.id, leadId: lead.id },
    include: { messages: { orderBy: { createdAt: "desc" }, take: MAX_HISTORY } },
  });

  // 4. Store the inbound message.
  await prisma.message.create({
    data: {
      conversationId: conversation.id,
      direction: "INBOUND",
      sender: "PATIENT",
      body: msg.body,
      externalId: msg.externalId || null,
    },
  });

  // Consent bookkeeping: first inbound message = opt-in (WhatsApp treats a
  // user-initiated message as consent to reply). Never overwrite the original
  // opt-in timestamp.
  if (!lead.optInAt) {
    await prisma.lead.update({ where: { id: lead.id }, data: { optInAt: new Date() } });
  }

  // STOP / START — must be honoured before anything else, including AI replies.
  if (isStopMessage(msg.body)) {
    await prisma.lead.update({ where: { id: lead.id }, data: { optOutAt: new Date() } });
    await cancelFollowUps(lead.id);
    const wa = getWhatsApp();
    const confirmation = "You won't receive any more messages from us. Reply START anytime to resume. Take care! 🙏";
    const res = await wa.sendText({ to: msg.from, body: confirmation });
    await prisma.message.create({
      data: {
        conversationId: conversation.id,
        direction: "OUTBOUND",
        sender: "SYSTEM",
        body: confirmation,
        externalId: res.externalId,
      },
    });
    return;
  }
  if (isStartMessage(msg.body) && lead.optOutAt) {
    await prisma.lead.update({ where: { id: lead.id }, data: { optOutAt: null } });
    // fall through — the AI can greet them again below
  } else if (lead.optOutAt) {
    // Opted out: store the message for the clinic to see, but send nothing.
    return;
  }

  // If a human has taken over, or auto-reply is off, stop here.
  if (conversation.aiPaused || clinic.settings?.autoReply === false) return;

  // Subscription gate: don't run the paid AI for inactive / expired-trial
  // clinics. The message is still captured above so no lead is lost.
  if (!clinicCanUseAI(clinic)) {
    console.warn(`[conversation] clinic ${clinic.id} not on an active plan; skipping AI reply`);
    return;
  }

  // Cost circuit-breaker: cap AI replies per clinic per rolling 24h.
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const aiRepliesToday = await prisma.message.count({
    where: {
      conversation: { clinicId: clinic.id },
      sender: "AI",
      direction: "OUTBOUND",
      createdAt: { gte: since24h },
    },
  });
  if (aiRepliesToday >= AI_DAILY_CAP) {
    console.error(`[conversation] clinic ${clinic.id} hit AI_DAILY_CAP (${AI_DAILY_CAP}); skipping`);
    return;
  }

  // 5. Build context + history and run the receptionist.
  const history: ChatTurn[] = [...conversation.messages]
    .reverse()
    .map((m) => ({ role: m.sender === "PATIENT" ? "patient" : "assistant", content: m.body }));
  history.push({ role: "patient", content: msg.body });

  const ctx = buildClinicContext(clinic, clinic.settings);
  ctx.currentAppointments = activeAppointments.map(
    (a) => `${a.patientName}: ${formatSlot(a.scheduledAt, clinic.timezone)}`
  );
  const result = await runReceptionist(ctx, history);

  // 6. Persist any extracted info on the lead.
  const updates: Record<string, unknown> = {};
  if (result.extracted.name && !lead.name) updates.name = result.extracted.name;
  if (result.extracted.treatmentInterest) updates.treatmentInterest = result.extracted.treatmentInterest;
  if (!isBooked && (result.extracted.name || result.extracted.treatmentInterest)) {
    updates.status = "QUALIFIED";
  }
  if (Object.keys(updates).length) {
    await prisma.lead.update({ where: { id: lead.id }, data: updates });
  }

  // 7. If the AI gathered enough to book, create the appointment — but only
  // after validating the LLM-extracted slot is a sane future datetime. A
  // hallucinated or injected slot (past date, year 9999) must never become a
  // real booking with reminders.
  const slot = parseSlot(result.extracted.preferredSlotISO, clinic.timezone);
  if (result.readyToBook && slot && isValidFutureSlot(slot)) {
    const booking = await bookForPatient({
      clinicId: clinic.id,
      leadId: lead.id,
      phone: lead.phone,
      name: result.extracted.name || lead.name,
      treatment: result.extracted.treatmentInterest || lead.treatmentInterest,
      slot,
    });

    if (booking.outcome === "taken") {
      // Replace the AI's "booked!" reply with a request for another time.
      result.reply = `So sorry — ${formatSlot(slot, clinic.timezone)} is already taken 🙏 Could you share another time that works?`;
      if (!isBooked) await ensureFollowUps(clinic, lead.id);
    } else {
      await prisma.lead.update({ where: { id: lead.id }, data: { status: "BOOKED" } });
      await cancelFollowUps(lead.id);
      if (booking.outcome !== "unchanged" && clinic.settings?.remindersEnabled !== false) {
        await scheduleReminders(clinic.id, booking.appointment.id, slot);
      }
    }
  } else {
    if (result.readyToBook) {
      // The AI thinks it booked, but gave no usable time. Never confirm a
      // booking that doesn't exist.
      result.reply = "Almost there! Could you please confirm the day and time you'd like to visit? 🙂";
    }
    if (!isBooked) await ensureFollowUps(clinic, lead.id);
  }

  // 8. Send the reply and store it.
  const wa = getWhatsApp();
  const sent = await wa.sendText({ to: msg.from, body: result.reply });
  if (!sent.ok) console.error(`[conversation] reply to lead ${lead.id} failed: ${sent.error}`);
  await prisma.message.create({
    data: {
      conversationId: conversation.id,
      direction: "OUTBOUND",
      sender: "AI",
      body: result.reply,
      externalId: sent.externalId,
    },
  });
}

async function ensureFollowUps(
  clinic: { id: string; settings: { followUpsEnabled: boolean } | null },
  leadId: string
) {
  if (clinic.settings?.followUpsEnabled !== false) await scheduleFollowUps(clinic.id, leadId);
}

function formatSlot(slot: Date, timeZone: string): string {
  return slot.toLocaleString("en-IN", {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function buildClinicContext(
  clinic: { name: string; timezone: string },
  settings: {
    greeting: string;
    aboutClinic: string;
    addressText: string;
    treatments: unknown;
    faqs: unknown;
    businessHours: unknown;
  } | null
): ClinicContext {
  const todayISO = new Date().toLocaleDateString("en-CA", { timeZone: clinic.timezone });
  return {
    clinicName: clinic.name,
    greeting: settings?.greeting ?? "Hi! How can we help you today? 🦷",
    aboutClinic: settings?.aboutClinic ?? "",
    addressText: settings?.addressText ?? "",
    treatments: (settings?.treatments as ClinicContext["treatments"]) ?? [],
    faqs: (settings?.faqs as ClinicContext["faqs"]) ?? [],
    businessHours: (settings?.businessHours as ClinicContext["businessHours"]) ?? {},
    timezone: clinic.timezone,
    todayISO,
    currentAppointments: [],
  };
}
