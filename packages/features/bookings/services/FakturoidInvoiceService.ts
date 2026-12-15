import { createHash } from "node:crypto";
import process from "node:process";
import { getPaymentAppData } from "@calcom/app-store/_utils/payments/getPaymentAppData";
import dayjs from "@calcom/dayjs";
import { convertFromSmallestToPresentableCurrencyUnit } from "@calcom/lib/currencyConversions";
import { ErrorWithCode } from "@calcom/lib/errors";
import isSmsCalEmail from "@calcom/lib/isSmsCalEmail";
import logger from "@calcom/lib/logger";
import { prisma } from "@calcom/prisma";
import { EventTypeMetaDataSchema, eventTypeBookingFields } from "@calcom/prisma/zod-utils";
import { z } from "zod";
import type { InvoiceTarget, IssueInvoice } from "../lib/fakturoidInvoice";
import { invoiceMethod } from "../lib/fakturoidInvoice";
import { bookingResponsesDbSchema } from "../lib/getBookingResponsesSchema";
import { getCalEventResponses } from "../lib/getCalEventResponses";
import { getChosenPaymentMethod } from "../lib/payment/bankTransfer";
import { getBookerCharge } from "../lib/payment/calculatePaymentAmount";

type Organizer = { id: number; email: string; timeZone: string };
const id = z.number().int().positive();
const subject = z.object({
  id,
  name: z.string(),
  email: z.string().nullish(),
  street: z.string().nullish(),
  city: z.string().nullish(),
  zip: z.string().nullish(),
  country: z.string().nullish(),
  registration_no: z.string().nullish(),
  vat_no: z.string().nullish(),
});
const account = z.object({
  name: z.string(),
  currency: z.string(),
  vat_mode: z.enum(["vat_payer", "non_vat_payer", "identified_person"]),
  vat_rate: z.number().nullish(),
  invoice_payment_method: z.string().nullish(),
});
const invoice = z.object({
  id,
  number: z.string().min(1),
  status: z.string().min(1),
  currency: z.string(),
  total: z.coerce.number(),
  custom_id: z.string(),
  remaining_amount: z.coerce.number(),
  payments: z.array(z.object({ id })),
});

async function connect(user: Organizer) {
  const {
    FAKTUROID_ACCOUNT_SLUG: slug,
    FAKTUROID_CLIENT_ID: client,
    FAKTUROID_CLIENT_SECRET: secret,
  } = process.env;
  if (!slug || !/^[a-z0-9-]+$/i.test(slug) || !client || !secret) {
    throw ErrorWithCode.Factory.InternalServerError("fakturoid_setup");
  }
  async function request<T>(
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    auth: string,
    body?: object
  ) {
    const response = await fetch(`https://app.fakturoid.cz/api/v3/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "User-Agent": `Cal.diy (${user.email})`,
        Authorization: auth,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body && JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
      throw ErrorWithCode.Factory.BadRequest("fakturoid_rejected", { rejected: true });
    }
    if (!response.ok) throw ErrorWithCode.Factory.InternalServerError("fakturoid_unavailable");
    return schema.parse(await response.json());
  }
  const token = await request(
    "oauth/token",
    z.object({ access_token: z.string().min(1) }),
    `Basic ${Buffer.from(`${client}:${secret}`).toString("base64url")}`,
    { grant_type: "client_credentials" }
  );
  const call = <T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: object) =>
    request(`accounts/${slug}/${path}`, schema, `Bearer ${token.access_token}`, body);
  return {
    slug,
    call,
    async find(reference: string) {
      const matches = await call(
        `invoices.json?custom_id=${encodeURIComponent(reference)}`,
        invoice.pick({ id: true, number: true, status: true, custom_id: true }).array()
      );
      if (matches.length > 1 || matches.some((doc) => doc.custom_id !== reference)) {
        throw ErrorWithCode.Factory.BookingConflict("fakturoid_duplicate");
      }
      const [doc] = matches;
      if (doc) return { invoiceId: doc.id, number: doc.number, paid: doc.status === "paid" };
    },
  };
}

function invoicePayers<T extends { email: string; bookingSeat: { id: number } | null }>(booking: {
  id: number;
  attendees: T[];
  responses: unknown;
  eventType: { seatsPerTimeSlot: number | null } | null;
}) {
  const seated = booking.eventType?.seatsPerTimeSlot || booking.attendees.some((a) => a.bookingSeat);
  const primary = z.object({ email: z.string() }).safeParse(booking.responses);
  const booker = booking.attendees.find((a) => a.email.toLowerCase() === primary.data?.email.toLowerCase());
  const primaryAttendees = booker ? [booker] : booking.attendees.slice(0, 1);
  const payers = seated ? booking.attendees.filter((a) => a.bookingSeat) : primaryAttendees;
  return payers.map((attendee) => ({
    ...attendee,
    seatId: attendee.bookingSeat?.id ?? null,
    reference: attendee.bookingSeat ? `cal-seat-${attendee.bookingSeat.id}` : `cal-booking-${booking.id}`,
  }));
}

async function recipients(user: Organizer, bookingId: number) {
  if (String(user.id) !== process.env.FAKTUROID_USER_ID) throw ErrorWithCode.Factory.Forbidden();
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId: user.id },
    select: {
      id: true,
      status: true,
      rescheduled: true,
      startTime: true,
      responses: true,
      metadata: true,
      eventType: {
        select: {
          title: true,
          price: true,
          currency: true,
          metadata: true,
          bookingFields: true,
          seatsPerTimeSlot: true,
        },
      },
      attendees: {
        orderBy: { id: "asc" },
        select: {
          name: true,
          email: true,
          bookingSeat: { select: { id: true, data: true, metadata: true } },
        },
      },
    },
  });
  if (!booking) throw ErrorWithCode.Factory.BookingNotFound();
  return {
    booking,
    payers: invoicePayers(booking).map(({ bookingSeat, ...payer }) => ({
      ...payer,
      metadata: bookingSeat ? bookingSeat.metadata : booking.metadata,
      answers: bookingSeat
        ? z.object({ responses: z.unknown() }).safeParse(bookingSeat.data).data?.responses
        : booking.responses,
    })),
  };
}

type Recipients = Awaited<ReturnType<typeof recipients>>;

function estimatePrice(
  event: NonNullable<Recipients["booking"]["eventType"]>,
  answers: unknown,
  email: string
) {
  const bookingFields = eventTypeBookingFields.parse(event.bookingFields ?? []);
  const { responses } = getCalEventResponses({
    bookingFields,
    responses: { ...bookingResponsesDbSchema.parse(answers ?? {}), email },
  });
  const app = getPaymentAppData({ ...event, metadata: EventTypeMetaDataSchema.parse(event.metadata) });
  return getBookerCharge({
    eventTypeMetadata: event.metadata,
    paymentAppData: app.enabled ? app : { ...event, appId: null },
    bookingFields,
    responses,
  });
}

async function getPrice(
  bookingId: number,
  { booking, payers }: Recipients,
  payer: Recipients["payers"][number]
) {
  const transfer = z
    .object({ bankTransferAmount: z.coerce.number().positive(), bankTransferCurrency: z.string() })
    .safeParse(payer.metadata);
  if (transfer.success) {
    return {
      amount: transfer.data.bankTransferAmount,
      currency: transfer.data.bankTransferCurrency.toUpperCase(),
      method: "bank",
      source: "transfer" as const,
    };
  }
  const payments = await prisma.payment.findMany({
    where: { bookingId, success: true, refunded: false },
    select: { amount: true, currency: true, appId: true, data: true, paymentOption: true },
  });
  // A payment on a shared class is not proof that this particular attendee paid.
  const matches = payments.filter((payment) => {
    const email = z.object({ metadata: z.object({ bookerEmail: z.string() }) }).safeParse(payment.data).data
      ?.metadata.bookerEmail;
    return (
      payment.paymentOption !== "HOLD" &&
      (email ? email.toLowerCase() === payer.email.toLowerCase() : payers.length === 1)
    );
  });
  const paid = matches.length === 1 ? matches[0] : null;
  const method = paid?.appId ?? getChosenPaymentMethod(payer.answers);
  const event = booking.eventType;
  if (!event) throw ErrorWithCode.Factory.EventTypeNotFound();
  const price = paid ?? estimatePrice(event, payer.answers, payer.email);
  const methods: Record<string, string> = { stripe: "card", bank_transfer: "bank", paypal: "paypal" };
  return {
    amount: convertFromSmallestToPresentableCurrencyUnit(price.amount, price.currency),
    currency: price.currency.toUpperCase(),
    method: method && methods[method],
    source: paid ? ("payment" as const) : ("estimate" as const),
  };
}

async function prepare(user: Organizer, { bookingId, seatId }: InvoiceTarget) {
  const data = await recipients(user, bookingId);
  const { booking, payers } = data;
  const payer = payers.find((p) => p.seatId === seatId);
  if (!payer || !booking.eventType || booking.status !== "ACCEPTED" || booking.rescheduled) {
    throw ErrorWithCode.Factory.BadRequest("fakturoid_stale");
  }
  const { email, reference } = payer;
  if (!z.string().email().safeParse(email).success || isSmsCalEmail(email)) {
    throw ErrorWithCode.Factory.BadRequest("fakturoid_email");
  }
  if (await prisma.fakturoidInvoice.findUnique({ where: { reference }, select: { reference: true } })) {
    throw ErrorWithCode.Factory.BookingConflict("fakturoid_duplicate");
  }
  const [api, price] = await Promise.all([connect(user), getPrice(bookingId, data, payer)]);
  const [issuer, subjects] = await Promise.all([
    api.call("account.json", account),
    api.call(`subjects/search.json?query=${encodeURIComponent(email)}`, subject.array()),
  ]);
  const matches = subjects.filter((s) => s.email?.trim().toLowerCase() === email.toLowerCase());
  if (matches.length > 1 || subjects.length >= 40) {
    throw ErrorWithCode.Factory.BadRequest("fakturoid_ambiguous");
  }
  if (issuer.currency !== price.currency) throw ErrorWithCode.Factory.BadRequest("fakturoid_currency");
  const customer = matches.at(0);
  const today = dayjs().tz(user.timeZone).format("YYYY-MM-DD");
  const draft = {
    ...price,
    today,
    email,
    issuer: issuer.name,
    name: customer?.name ?? payer.name,
    description: `${booking.eventType.title} (${dayjs(booking.startTime).tz(user.timeZone).format("YYYY-MM-DD")})`,
    method: invoiceMethod.parse(price.method ?? issuer.invoice_payment_method ?? "bank"),
    vatRate: issuer.vat_mode === "vat_payer" ? z.number().parse(issuer.vat_rate) : 0,
  };
  const revision = createHash("sha256")
    .update(JSON.stringify([api.slug, reference, customer, draft]))
    .digest("hex");
  const billingDetails =
    customer &&
    [
      customer.street,
      customer.city,
      customer.zip,
      customer.country,
      customer.registration_no,
      customer.vat_no,
    ]
      .filter(Boolean)
      .join(", ");
  return { api, reference, customer, preview: { ...draft, billingDetails, revision } };
}

async function invoiceLinks(user: Organizer, references: string[]) {
  const links = await prisma.fakturoidInvoice.findMany({
    where: { reference: { in: references } },
    select: { reference: true, account: true, invoiceId: true, number: true, paid: true },
  });
  // Reconcile lost responses by reading the remote document, never by repeating a financial write.
  const unconfirmed = links.filter(
    (link) => !link.paid && link.account === process.env.FAKTUROID_ACCOUNT_SLUG
  );
  const byReference = new Map(links.map((link) => [link.reference, link]));
  if (unconfirmed.length) {
    const client = connect(user);
    const results = await Promise.allSettled(
      unconfirmed.map(({ reference }) => client.then((api) => api.find(reference)))
    );
    results.forEach((result, index) => {
      const link = unconfirmed[index];
      if (result.status === "rejected") {
        logger.warn("Could not verify Fakturoid invoice; retaining unconfirmed status", {
          reference: link.reference,
        });
        return;
      }
      const match = result.value;
      if (match && (!link.invoiceId || match.invoiceId === link.invoiceId)) {
        byReference.set(link.reference, { ...link, ...match });
      }
    });
  }
  return byReference;
}

export async function listInvoicesForBookings(user: Organizer, bookingIds: number[]) {
  if (String(user.id) !== process.env.FAKTUROID_USER_ID) return null;
  const bookings = await prisma.booking.findMany({
    where: { id: { in: bookingIds }, userId: user.id },
    select: {
      id: true,
      status: true,
      rescheduled: true,
      responses: true,
      eventType: { select: { seatsPerTimeSlot: true } },
      attendees: {
        orderBy: { id: "asc" },
        select: { name: true, email: true, bookingSeat: { select: { id: true } } },
      },
    },
  });
  const groups = bookings.map((booking) => ({
    id: booking.id,
    canIssue: booking.status === "ACCEPTED" && !booking.rescheduled && !!booking.eventType,
    payers: invoicePayers(booking),
  }));
  const links = await invoiceLinks(
    user,
    groups.flatMap(({ payers }) => payers.map((p) => p.reference))
  );
  return Object.fromEntries(
    groups.map(({ id, canIssue, payers }) => {
      const invoices = payers.map(({ name, email, seatId, reference }) => {
        const link = links.get(reference);
        const url = link && `https://app.fakturoid.cz/${link.account}/invoices`;
        return {
          name,
          email,
          seatId,
          number: link?.number,
          paid: link?.paid,
          url: link?.invoiceId ? `${url}/${link.invoiceId}` : url,
          canIssue: !link && canIssue,
        };
      });
      return [id, invoices] as const;
    })
  );
}

export async function listInvoices(user: Organizer, bookingId: number) {
  const invoices = await listInvoicesForBookings(user, [bookingId]);
  if (!invoices) return [];
  if (!invoices[bookingId]) throw ErrorWithCode.Factory.BookingNotFound();
  return invoices[bookingId];
}

export async function previewInvoice(user: Organizer, input: InvoiceTarget) {
  return (await prepare(user, input)).preview;
}

export async function issuePaidInvoice(user: Organizer, input: IssueInvoice) {
  const { api, reference, customer, preview } = await prepare(user, input);
  if (input.revision !== preview.revision || input.paidOn > preview.today || input.issuedOn > preview.today) {
    throw ErrorWithCode.Factory.BadRequest("fakturoid_stale");
  }
  const existing = await api.find(reference);
  // Reserve before any remote write. A timeout after sending the invoice must never allow a second issue.
  const claim = await prisma.fakturoidInvoice.createMany({
    data: [{ reference, account: api.slug, ...existing }],
    skipDuplicates: true,
  });
  if (existing || !claim.count) throw ErrorWithCode.Factory.BookingConflict("fakturoid_duplicate");
  let submitted = false;
  let created: z.infer<typeof invoice>;
  try {
    const recipient =
      customer ?? (await api.call("subjects.json", subject, { name: input.name, email: preview.email }));
    submitted = true;
    created = await api.call("invoices.json", invoice, {
      custom_id: reference,
      subject_id: recipient.id,
      client_name: input.name,
      document_type: "invoice",
      issued_on: input.issuedOn,
      payment_method: input.method,
      currency: preview.currency,
      vat_price_mode: "from_total_with_vat",
      show_already_paid_note_in_pdf: true,
      lines: [
        {
          name: input.description,
          quantity: 1,
          unit_price: input.amount.toFixed(2),
          vat_rate: preview.vatRate,
        },
      ],
    });
  } catch (error) {
    if (!submitted || (error instanceof ErrorWithCode && error.data?.rejected)) {
      await prisma.fakturoidInvoice.delete({ where: { reference }, select: { reference: true } });
      throw error;
    }
    throw ErrorWithCode.Factory.InternalServerError("fakturoid_check_status");
  }
  if (created.custom_id !== reference) {
    throw ErrorWithCode.Factory.InternalServerError("fakturoid_check_status");
  }
  await prisma.fakturoidInvoice.update({
    where: { reference },
    data: { invoiceId: created.id, number: created.number },
    select: { reference: true },
  });
  if (created.currency !== preview.currency || created.total !== input.amount) {
    throw ErrorWithCode.Factory.BadRequest("fakturoid_payment_check");
  }
  if (created.status !== "paid") {
    if (
      !["open", "overdue"].includes(created.status) ||
      created.payments.length ||
      created.remaining_amount !== input.amount
    ) {
      throw ErrorWithCode.Factory.BadRequest("fakturoid_payment_check");
    }
    const payment = z.object({
      id,
      paid_on: z.literal(input.paidOn),
      amount: z.coerce.number().refine((a) => a === input.amount),
      currency: z.literal(preview.currency),
    });
    try {
      await api.call(`invoices/${created.id}/payments.json`, payment, {
        paid_on: input.paidOn,
        amount: input.amount.toFixed(2),
        mark_document_as_paid: true,
        send_thank_you_email: false,
      });
    } catch {
      throw ErrorWithCode.Factory.InternalServerError("fakturoid_payment_check");
    }
  }
  await prisma.fakturoidInvoice.update({
    where: { reference },
    data: { paid: true },
    select: { reference: true },
  });
}
