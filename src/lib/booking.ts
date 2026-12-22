import type { Appointment, AppointmentStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// ----------------------------------------------------------------------------
// Booking with a double-booking guard. A slot conflicts if the clinic already
// has an active (REQUESTED/CONFIRMED) appointment less than CONFLICT_WINDOW_MIN
// away; back-to-back 30-minute slots are fine. Simple by design: it treats the
// clinic as one chair — per-dentist calendars come later.
//
// Every check-then-write runs under a per-clinic lock, so two patients asking
// for the same slot at the same moment can't both get it.
// ----------------------------------------------------------------------------

export const CONFLICT_WINDOW_MIN = 30;
export const ACTIVE_STATUSES: AppointmentStatus[] = ["REQUESTED", "CONFIRMED"];

/** Pure helper: the (from, to) range, exclusive, a slot must have to itself. */
export function conflictRange(slot: Date, windowMin = CONFLICT_WINDOW_MIN): { from: Date; to: Date } {
  return {
    from: new Date(slot.getTime() - windowMin * 60 * 1000),
    to: new Date(slot.getTime() + windowMin * 60 * 1000),
  };
}

async function hasConflict(
  tx: Prisma.TransactionClient,
  clinicId: string,
  slot: Date,
  excludeAppointmentId?: string
): Promise<boolean> {
  const { from, to } = conflictRange(slot);
  const count = await tx.appointment.count({
    where: {
      clinicId,
      scheduledAt: { gt: from, lt: to },
      status: { in: ACTIVE_STATUSES },
      ...(excludeAppointmentId ? { id: { not: excludeAppointmentId } } : {}),
    },
  });
  return count > 0;
}

async function withClinicLock<T>(clinicId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    // Released automatically when the transaction ends.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"booking:" + clinicId}))`;
    return fn(tx);
  });
}

/** Create an appointment, or return null if the slot is taken. */
export async function createIfFree(data: Prisma.AppointmentUncheckedCreateInput): Promise<Appointment | null> {
  return withClinicLock(data.clinicId, async (tx) => {
    if (await hasConflict(tx, data.clinicId, new Date(data.scheduledAt))) return null;
    return tx.appointment.create({ data });
  });
}

/** Update an appointment, or return null if its new slot is taken. */
export async function updateIfFree(
  clinicId: string,
  appointmentId: string,
  data: Prisma.AppointmentUncheckedUpdateInput & { scheduledAt?: Date }
): Promise<Appointment | null> {
  return withClinicLock(clinicId, async (tx) => {
    if (data.scheduledAt && (await hasConflict(tx, clinicId, data.scheduledAt, appointmentId))) return null;
    return tx.appointment.update({ where: { id: appointmentId }, data });
  });
}

const firstWord = (s: string) => s.trim().toLowerCase().split(/\s+/)[0] ?? "";

/** "Ravi" and "Ravi Kumar" are the same patient; an unknown name matches anyone. */
export function sameName(a: string | null, b: string | null): boolean {
  if (!a || !b || a === "Patient" || b === "Patient") return true;
  return firstWord(a) === firstWord(b);
}

export type PatientBooking =
  | { outcome: "created" | "moved" | "unchanged"; appointment: Appointment }
  | { outcome: "taken" };

/**
 * Book a slot a patient asked for over WhatsApp. If they already hold an
 * upcoming appointment, the same slot is a no-op (the AI often repeats itself)
 * and a different slot moves it. A different name on the same phone (a family
 * member) gets a booking of its own.
 */
export async function bookForPatient(input: {
  clinicId: string;
  leadId: string;
  phone: string;
  name: string | null;
  treatment: string | null;
  slot: Date;
}): Promise<PatientBooking> {
  return withClinicLock(input.clinicId, async (tx) => {
    const own = await tx.appointment.findMany({
      where: {
        clinicId: input.clinicId,
        leadId: input.leadId,
        status: { in: ACTIVE_STATUSES },
        // Small look-back so "running late, can I come at 5?" moves today's visit.
        scheduledAt: { gt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      },
      orderBy: { scheduledAt: "asc" },
    });
    const mine = own.filter((a) => sameName(a.patientName, input.name));

    const same = mine.find((a) => a.scheduledAt.getTime() === input.slot.getTime());
    if (same) return { outcome: "unchanged", appointment: same };

    const toMove = mine.length === 1 ? mine[0] : null;
    if (await hasConflict(tx, input.clinicId, input.slot, toMove?.id)) return { outcome: "taken" };

    if (toMove) {
      const appointment = await tx.appointment.update({
        where: { id: toMove.id },
        // Back to REQUESTED: the clinic has not confirmed the new time.
        data: { scheduledAt: input.slot, status: "REQUESTED" },
      });
      return { outcome: "moved", appointment };
    }

    const appointment = await tx.appointment.create({
      data: {
        clinicId: input.clinicId,
        leadId: input.leadId,
        patientName: input.name || "Patient",
        phone: input.phone,
        treatment: input.treatment,
        scheduledAt: input.slot,
        status: "REQUESTED",
      },
    });
    return { outcome: "created", appointment };
  });
}
