// End-to-end tests of the money paths against a real Postgres database.
// OpenAI is replaced by a local stub server and WhatsApp by the mock provider;
// everything else (Prisma, SQL, locking, route handlers) is the real code.
//
// Skipped unless TEST_DATABASE_URL is set. The database is WIPED, so it must be
// a local one with "test" in its name. Set it up with:
//   DATABASE_URL=$TEST_DATABASE_URL npx prisma migrate deploy
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL not set";
if (url) {
  const u = new URL(url);
  if (!["localhost", "127.0.0.1"].includes(u.hostname) || !u.pathname.includes("test")) {
    throw new Error('TEST_DATABASE_URL must be a local database with "test" in its name; it gets wiped');
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CLINIC_NUMBER = "+919999900000";
const RAVI = "+919876543210";
const PRIYA = "+919812345678";

type Ai = { reply: string; name?: string | null; slot?: string | null; book?: boolean; treatment?: string | null };
let ai: Ai = { reply: "Hello!" };
let lastPrompt = "";
let server: http.Server;

let db: typeof import("../src/lib/prisma").prisma;
let handleInbound: typeof import("../src/lib/conversation").handleInbound;
let autos: typeof import("../src/lib/automations");
let billing: typeof import("../src/lib/billing");
let scheduling: typeof import("../src/lib/scheduling");
let razorpay: typeof import("../src/app/api/billing/razorpay-webhook/route");
let wa: import("../src/lib/whatsapp").WhatsAppProvider;

let sent: { to: string; text: string; template?: string }[] = [];
let failSends = false;
let clinicId = "";

before(async () => {
  if (skip) return;
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      lastPrompt = JSON.parse(raw).messages[0].content;
      const content = JSON.stringify({
        reply: ai.reply,
        extracted: {
          name: ai.name ?? null,
          treatmentInterest: ai.treatment ?? null,
          preferredSlotISO: ai.slot ?? null,
        },
        readyToBook: ai.book ?? false,
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  process.env.DATABASE_URL = url;
  process.env.OPENAI_API_KEY = "test";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.WHATSAPP_PROVIDER = "mock";
  process.env.RAZORPAY_WEBHOOK_SECRET = "whsec";

  db = (await import("../src/lib/prisma")).prisma;
  ({ handleInbound } = await import("../src/lib/conversation"));
  autos = await import("../src/lib/automations");
  billing = await import("../src/lib/billing");
  scheduling = await import("../src/lib/scheduling");
  razorpay = await import("../src/app/api/billing/razorpay-webhook/route");
  wa = (await import("../src/lib/whatsapp")).getWhatsApp();
  wa.sendText = async (m) => {
    sent.push({ to: m.to, text: m.body });
    return { ok: true, externalId: crypto.randomUUID() };
  };
  wa.sendTemplate = async (m) => {
    if (failSends) return { ok: false, externalId: null, error: "simulated outage" };
    sent.push({ to: m.to, text: m.bodyPreview, template: m.template });
    return { ok: true, externalId: crypto.randomUUID() };
  };
});

after(async () => {
  if (skip) return;
  await db.$disconnect();
  server.close();
});

beforeEach(async () => {
  if (skip) return;
  await db.clinic.deleteMany(); // cascades to everything else
  sent = [];
  failSends = false;
  const clinic = await db.clinic.create({
    data: {
      name: "Smile Dental",
      whatsappNumber: CLINIC_NUMBER,
      trialEndsAt: new Date(Date.now() + 14 * DAY),
      settings: { create: { ownerPhone: "+919000000001" } },
    },
  });
  clinicId = clinic.id;
});

/** Naive clinic-local ISO time, `days` ahead, the way the AI returns it. */
function slot(days: number, time = "16:00"): string {
  const d = new Date(Date.now() + days * DAY).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return `${d}T${time}:00`;
}
const utc = (naive: string) => new Date(naive + "+05:30");

async function say(from: string, body: string, reply: Ai) {
  ai = reply;
  await handleInbound({ from, to: CLINIC_NUMBER, body, externalId: crypto.randomUUID(), timestamp: new Date() });
  return sent[sent.length - 1]?.text;
}
const book = (from: string, name: string | null, s: string) =>
  say(from, "book me", { reply: "Booked!", name, slot: s, book: true });
const leadOf = (phone: string) =>
  db.lead.findFirstOrThrow({ where: { phone }, include: { appointments: true, followUps: true } });
const setClinic = (data: object) => db.clinic.update({ where: { id: clinicId }, data });

async function makeLead(data: object = {}) {
  return db.lead.create({ data: { clinicId, phone: RAVI, name: "Ravi", status: "ENGAGED", ...data } });
}

// ---- Booking ---------------------------------------------------------------

test("booking stores the right time, sets reminders and cancels follow-ups", { skip }, async () => {
  await say(RAVI, "hi", { reply: "Hello!" });
  assert.equal((await leadOf(RAVI)).followUps.length, 3);

  assert.equal(await book(RAVI, "Ravi", slot(3)), "Booked!");
  const lead = await leadOf(RAVI);
  assert.equal(lead.status, "BOOKED");
  assert.equal(lead.appointments.length, 1);
  assert.equal(lead.appointments[0].scheduledAt.toISOString(), utc(slot(3)).toISOString());
  assert.ok(lead.followUps.every((f) => f.status === "CANCELLED"));
  assert.equal(await db.reminder.count({ where: { status: "PENDING" } }), 2);
});

test("AI repeating the same slot does not tell the patient it was taken", { skip }, async () => {
  await book(RAVI, "Ravi", slot(3));
  assert.equal(await say(RAVI, "thanks", { reply: "See you!", name: "Ravi", slot: slot(3), book: true }), "See you!");
  assert.equal((await leadOf(RAVI)).appointments.length, 1);
});

test("a booked patient who keeps chatting stays booked and gets no follow-ups", { skip }, async () => {
  await book(RAVI, "Ravi", slot(9));
  await say(RAVI, "where are you located?", { reply: "MG Road", name: "Ravi", treatment: "Cleaning" });
  const lead = await leadOf(RAVI);
  assert.equal(lead.status, "BOOKED");
  assert.equal(lead.followUps.filter((f) => f.status === "PENDING").length, 0);
  assert.match(lastPrompt, /ALREADY BOOKED: Ravi/);
  sent = [];
  await autos.processFollowUps(new Date(Date.now() + 1.1 * DAY));
  assert.equal(sent.length, 0);
});

test("a lead marked BOOKED by hand stays booked", { skip }, async () => {
  await makeLead({ status: "BOOKED" });
  await say(RAVI, "ok", { reply: "ok", name: "Ravi" });
  const lead = await leadOf(RAVI);
  assert.equal(lead.status, "BOOKED");
  assert.equal(lead.followUps.length, 0);
});

test("asking for a new time moves the appointment and its reminders", { skip }, async () => {
  await book(RAVI, "Ravi", slot(5));
  await book(RAVI, "Ravi Kumar", slot(3));
  const lead = await leadOf(RAVI);
  assert.equal(lead.appointments.length, 1);
  assert.equal(lead.appointments[0].scheduledAt.getTime(), utc(slot(3)).getTime());
  const r = await db.reminder.findFirstOrThrow({ where: { kind: "HOURS_2" } });
  assert.equal(r.scheduledFor.getTime(), utc(slot(3)).getTime() - 2 * HOUR);
});

test("moving an appointment closer drops the outdated 24h reminder", { skip }, async () => {
  const lead = await makeLead();
  const appt = await db.appointment.create({
    data: { clinicId, leadId: lead.id, patientName: "Ravi", phone: RAVI, scheduledAt: new Date(Date.now() + 5 * DAY) },
  });
  await scheduling.scheduleReminders(clinicId, appt.id, appt.scheduledAt);
  await scheduling.scheduleReminders(clinicId, appt.id, new Date(Date.now() + 5 * HOUR));
  const pending = await db.reminder.findMany({ where: { status: "PENDING" } });
  assert.deepEqual(pending.map((r) => r.kind), ["HOURS_2"]);
});

test("a family member on the same phone gets a separate appointment", { skip }, async () => {
  await book(RAVI, "Ravi", slot(3));
  await book(RAVI, "Asha", slot(3, "17:00"));
  assert.equal((await leadOf(RAVI)).appointments.length, 2);
});

test("another patient can't take the slot, but the next half hour is free", { skip }, async () => {
  await book(RAVI, "Ravi", slot(3));
  assert.match((await book(PRIYA, "Priya", slot(3, "16:15")))!, /already taken/);
  assert.equal((await leadOf(PRIYA)).appointments.length, 0);
  assert.equal(await book(PRIYA, "Priya", slot(3, "16:30")), "Booked!");
});

test("ten patients racing for one slot: exactly one gets it", { skip }, async () => {
  ai = { reply: "Booked!", slot: slot(3), book: true };
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      handleInbound({
        from: `+9198000000${10 + i}`, to: CLINIC_NUMBER, body: "4pm", externalId: crypto.randomUUID(), timestamp: new Date(),
      })
    )
  );
  assert.equal(await db.appointment.count(), 1);
  assert.equal(sent.filter((s) => s.text === "Booked!").length, 1);
  assert.equal(sent.filter((s) => /already taken/.test(s.text)).length, 9);
});

test("booking lock: simultaneous writes never double-book, over many rounds", { skip }, async () => {
  const { createIfFree } = await import("../src/lib/booking");
  const lead = await makeLead();
  await Promise.all(Array.from({ length: 10 }, () => db.$executeRaw`SELECT pg_sleep(0.05)`)); // warm the pool
  for (let round = 1; round <= 20; round++) {
    const scheduledAt = new Date(Date.now() + round * DAY);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        createIfFree({ clinicId, leadId: lead.id, patientName: "P", phone: RAVI, scheduledAt })
      )
    );
    assert.equal(results.filter(Boolean).length, 1, `round ${round}`);
  }
});

test("never confirms a booking with a past or missing time", { skip }, async () => {
  assert.match((await book(RAVI, "Ravi", "2020-01-01T10:00:00"))!, /confirm the day and time/);
  assert.match((await say(RAVI, "ok", { reply: "Booked!", name: "Ravi", book: true }))!, /confirm the day and time/);
  assert.equal(await db.appointment.count(), 0);
});

test("STOP halts everything until START", { skip }, async () => {
  await say(RAVI, "hi", { reply: "Hello!" });
  await say(RAVI, "STOP", { reply: "x" });
  sent = [];
  await say(RAVI, "hello?", { reply: "x" });
  await autos.processFollowUps(new Date(Date.now() + 1.1 * DAY));
  assert.equal(sent.length, 0);
  assert.equal(await say(RAVI, "START", { reply: "Welcome back" }), "Welcome back");
});

// ---- Scheduled messages ----------------------------------------------------

test("failed sends are retried, then sent once", { skip }, async () => {
  const lead = await makeLead({ optInAt: new Date() });
  await scheduling.scheduleFollowUps(clinicId, lead.id);
  const t = new Date(Date.now() + DAY + 60_000);

  failSends = true;
  assert.equal(await autos.processFollowUps(t), 0);
  let f = await db.followUp.findFirstOrThrow({ where: { stage: "DAY_1" } });
  assert.equal(f.status, "PENDING");
  assert.equal(f.attempts, 1);

  failSends = false;
  assert.equal(await autos.processFollowUps(new Date(t.getTime() + HOUR)), 1);
  assert.equal(await autos.processFollowUps(new Date(t.getTime() + HOUR)), 0);
  f = await db.followUp.findFirstOrThrow({ where: { stage: "DAY_1" } });
  assert.equal(f.status, "SENT");
});

test("sends that keep failing stop after the maximum attempts", { skip }, async () => {
  const lead = await makeLead();
  await db.followUp.create({ data: { clinicId, leadId: lead.id, stage: "DAY_1", scheduledFor: new Date() } });
  failSends = true;
  for (let i = 1; i <= 8; i++) await autos.processFollowUps(new Date(Date.now() + i * HOUR));
  const f = await db.followUp.findFirstOrThrow();
  assert.equal(f.status, "FAILED");
  assert.equal(f.attempts, autos.MAX_ATTEMPTS);
});

test("overlapping cron runs send each reminder once", { skip }, async () => {
  await book(RAVI, "Ravi", slot(3));
  sent = [];
  const t = new Date(utc(slot(3)).getTime() - 23.9 * HOUR);
  await Promise.all([1, 2, 3, 4, 5].map(() => autos.processReminders(t)));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /4:00 pm/);
});

test("a 24h reminder that is too late to say 'tomorrow' is not sent", { skip }, async () => {
  await book(RAVI, "Ravi", slot(3));
  sent = [];
  await autos.processReminders(new Date(utc(slot(3)).getTime() - 1.9 * HOUR));
  assert.deepEqual(sent.map((s) => s.template), ["reminder_2h"]);
});

test("manually added leads get follow-ups only with recorded consent", { skip }, async () => {
  const lead = await makeLead({ source: "MANUAL" });
  await scheduling.scheduleFollowUps(clinicId, lead.id);
  const t = new Date(Date.now() + 1.1 * DAY);
  assert.equal(await autos.processFollowUps(t), 0);
  assert.equal((await db.followUp.findFirstOrThrow({ where: { stage: "DAY_1" } })).status, "CANCELLED");

  const ok = await makeLead({ source: "MANUAL", phone: PRIYA, optInAt: new Date() });
  await scheduling.scheduleFollowUps(clinicId, ok.id);
  assert.equal(await autos.processFollowUps(t), 1);
});

test("nothing automated is sent once a trial or plan has ended", { skip }, async () => {
  await say(RAVI, "hi", { reply: "Hello!" });
  await book(PRIYA, "Priya", slot(3));
  sent = [];
  const t = new Date(utc(slot(3)).getTime() - 23.9 * HOUR);
  const lapsed = [
    { plan: "TRIAL" as const, trialEndsAt: new Date(Date.now() - DAY) },
    { plan: "STARTER" as const, paidUntil: new Date(Date.now() - 10 * DAY) },
  ];
  for (const state of lapsed) {
    await setClinic(state);
    await autos.processFollowUps(t);
    await autos.processReminders(t);
    await autos.processWeeklyReports(t);
    await say(RAVI, "hello?", { reply: "should not send" });
  }
  assert.equal(sent.length, 0);

  await setClinic({ plan: "STARTER", paidUntil: new Date(Date.now() + 30 * DAY) });
  assert.equal(await autos.processReminders(t), 1);
});

test("weekly report goes out once a week, and again after a failure", { skip }, async () => {
  const now = new Date();
  failSends = true;
  assert.equal(await autos.processWeeklyReports(now), 0);
  failSends = false;
  await Promise.all([1, 2, 3].map(() => autos.processWeeklyReports(now)));
  assert.equal(sent.length, 1);
  assert.equal(await autos.processWeeklyReports(new Date(now.getTime() + 7 * DAY)), 1);
});

// ---- Payments --------------------------------------------------------------

async function pay(id: string, amount: number, opts: { event?: string; secret?: string; clinic?: string } = {}) {
  const body = JSON.stringify({
    event: opts.event ?? "payment_link.paid",
    payload: {
      payment_link: { entity: { notes: { clinicId: opts.clinic ?? clinicId } } },
      payment: { entity: { id, amount, currency: "INR" } },
    },
  });
  const sig = crypto.createHmac("sha256", opts.secret ?? "whsec").update(body).digest("hex");
  const res = await razorpay.POST(
    new Request("http://x/", { method: "POST", body, headers: { "x-razorpay-signature": sig } })
  );
  return { status: res.status, outcome: res.status === 200 ? (await res.json()).outcome : null };
}
const clinicNow = () => db.clinic.findUniqueOrThrow({ where: { id: clinicId } });

test("a payment activates Starter from the end of the trial", { skip }, async () => {
  const trialEnd = (await clinicNow()).trialEndsAt!;
  assert.equal((await pay("pay_1", 249_900)).outcome, "applied");
  const c = await clinicNow();
  assert.equal(c.plan, "STARTER");
  assert.equal(c.paidUntil!.getTime(), billing.addMonths(trialEnd, 1).getTime());
});

test("a redelivered payment counts once; two different payments both count", { skip }, async () => {
  const base = new Date(Date.now() + 20 * DAY);
  await setClinic({ plan: "STARTER", paidUntil: base });
  const outcomes = await Promise.all([
    pay("pay_1", 249_900),
    pay("pay_1", 249_900, { event: "payment.captured" }),
    pay("pay_1", 249_900),
    pay("pay_2", 249_900),
  ]);
  assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ["applied", "applied", "duplicate", "duplicate"]);
  assert.equal((await clinicNow()).paidUntil!.getTime(), billing.addMonths(billing.addMonths(base, 1), 1).getTime());
});

test("wrong amounts, forged signatures and unknown clinics activate nothing", { skip }, async () => {
  assert.equal((await pay("pay_1", 100)).outcome, "needs_review");
  assert.equal((await pay("pay_2", 249_900, { secret: "wrong" })).status, 401);
  assert.equal((await pay("pay_3", 249_900, { clinic: "nope" })).outcome, "unknown_clinic");
  assert.equal((await clinicNow()).plan, "TRIAL");
  const p = await db.payment.findMany();
  assert.deepEqual(p.map((x) => [x.id, x.applied]), [["pay_1", false]]);
});

test("Pro and annual payments buy what they cost; Starter money can't downgrade Pro", { skip }, async () => {
  await pay("pay_1", 499_900);
  const pro = await clinicNow();
  assert.equal(pro.plan, "PRO");
  assert.equal((await pay("pay_2", 249_900)).outcome, "needs_review");
  assert.deepEqual(await clinicNow().then((c) => [c.plan, c.paidUntil]), ["PRO", pro.paidUntil]);

  const start = new Date(Date.now() - 30 * DAY);
  await setClinic({ paidUntil: start });
  await pay("pay_3", 1_798_800);
  const annual = await clinicNow();
  assert.equal(annual.plan, "STARTER");
  assert.ok(annual.paidUntil!.getTime() > Date.now() + 364 * DAY);
});

test("addMonths clamps to the end of short months", { skip }, () => {
  assert.equal(billing.addMonths(new Date("2027-01-31T10:00:00Z"), 1).toISOString(), "2027-02-28T10:00:00.000Z");
});
