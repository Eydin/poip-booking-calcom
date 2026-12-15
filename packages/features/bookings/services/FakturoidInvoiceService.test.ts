import db from "@calcom/testing/lib/__mocks__/prisma";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { issueInvoice } from "../lib/fakturoidInvoice";
import {
  issuePaidInvoice,
  listInvoices,
  listInvoicesForBookings,
  previewInvoice,
} from "./FakturoidInvoiceService";

const host = { id: 5, email: "host@example.org", timeZone: "Europe/Prague" };
const target = { bookingId: 10, seatId: 12 };
const request = vi.fn<typeof fetch>();
const lookup = vi.fn<() => Response>();
const created = {
  id: 45,
  number: "2027-01",
  status: "open",
  custom_id: "cal-seat-12",
  currency: "CZK",
  total: "1333.00",
  remaining_amount: "1333.00",
  payments: [],
};
const submit = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.stubEnv("FAKTUROID_USER_ID", String(host.id));
  vi.stubEnv("FAKTUROID_ACCOUNT_SLUG", "example");
  vi.stubEnv("FAKTUROID_CLIENT_ID", "test-client");
  vi.stubEnv("FAKTUROID_CLIENT_SECRET", "test-secret");
  lookup.mockImplementation(() => Response.json([]));
  submit.mockReset().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/invoices.json")) return Response.json(created, { status: 201 });
    if (path.endsWith("/invoices/45/payments.json")) {
      return Response.json({ id: 46, currency: "CZK", ...JSON.parse(String(init?.body)) }, { status: 201 });
    }
    throw new Error(`Unexpected write: ${path}`);
  });
  vi.stubGlobal(
    "fetch",
    request.mockReset().mockImplementation(async (url, init) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/oauth/token")) return Response.json({ access_token: "test" });
      if (init?.method === "POST") return submit(url, init);
      if (pathname.endsWith("/invoices.json")) return lookup();
      if (pathname.endsWith("/account.json"))
        return Response.json({ name: "Example", currency: "CZK", vat_mode: "non_vat_payer" });
      if (pathname.endsWith("/subjects/search.json"))
        return Response.json([{ id: 8, email: "client@example.org", name: "Client" }]);
      throw new Error(`Unexpected endpoint: ${pathname}`);
    })
  );
  await db.eventType.create({
    data: {
      id: 1,
      slug: "class",
      title: "Class",
      length: 120,
      currency: "czk",
      price: 125000,
      seatsPerTimeSlot: 20,
    },
  });
  await db.booking.create({
    data: {
      id: 10,
      uid: "class-booking",
      userId: host.id,
      title: "Class",
      eventTypeId: 1,
      status: "ACCEPTED",
      startTime: new Date("2027-01-16T10:00Z"),
      endTime: new Date("2027-01-16T12:00Z"),
    },
  });
  const emails = ["client@example.org", "other@example.org"];
  for (let index = 0; index < emails.length; index++) {
    const email = emails[index];
    const attendee = await db.attendee.create({
      data: { name: "Booker", email, bookingId: 10, timeZone: "UTC" },
    });
    await db.bookingSeat.create({
      data: {
        bookingId: 10,
        attendeeId: attendee.id,
        id: 12 + index,
        referenceUid: `seat-${index}`,
        metadata: index ? {} : { bankTransferAmount: "1333.00", bankTransferCurrency: "CZK" },
      },
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("loads private and class invoice links together without including another organizer's bookings", async () => {
  await db.eventType.create({ data: { id: 2, slug: "private", title: "Private", length: 60 } });
  const appointment = {
    title: "Private",
    eventTypeId: 2,
    startTime: new Date("2027-01-17T10:00Z"),
    endTime: new Date("2027-01-17T11:00Z"),
  };
  await db.booking.createMany({
    data: [
      { ...appointment, id: 12, uid: "private", userId: host.id, status: "ACCEPTED" },
      { ...appointment, id: 14, uid: "cancelled", userId: host.id, status: "CANCELLED" },
      { ...appointment, id: 15, uid: "other", userId: 7, status: "ACCEPTED" },
    ],
  });
  await db.attendee.createMany({
    data: [12, 14, 15].map((bookingId) => ({
      bookingId,
      name: "Booker",
      email: "client@example.org",
      timeZone: "UTC",
    })),
  });
  await db.fakturoidInvoice.create({
    data: { reference: "cal-seat-12", account: "example", invoiceId: 45, number: "2027-01", paid: true },
  });
  const findLinks = vi.spyOn(db.fakturoidInvoice, "findMany");
  const rows = await listInvoicesForBookings(host, [10, 12, 14, 15]);
  expect(findLinks).toHaveBeenCalledTimes(1);
  expect(rows?.[10]).toMatchObject([
    { seatId: 12, number: "2027-01", paid: true, canIssue: false },
    { seatId: 13, canIssue: true },
  ]);
  expect(rows?.[12]).toMatchObject([{ seatId: null, canIssue: true }]);
  expect(rows?.[14]).toMatchObject([{ canIssue: false }]);
  expect(rows?.[15]).toBeUndefined();
  expect(await listInvoicesForBookings({ ...host, id: 7 }, [15])).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

async function approval() {
  const draft = await previewInvoice(host, target);
  return issueInvoice.parse({
    ...draft,
    ...target,
    issuedOn: draft.today,
    paidOn: draft.today,
    paymentReceived: true,
  });
}

it("previews without writing, issues once per seat at its recorded amount and marks it paid without email", async () => {
  const input = await approval();
  expect(input).toMatchObject({ name: "Client", amount: 1333, method: "bank" });
  expect(issueInvoice.safeParse({ ...input, paymentReceived: false }).success).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  await issuePaidInvoice(host, input);
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_duplicate");
  expect(submit).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(submit.mock.calls[0][1]?.body))).toMatchObject({
    subject_id: 8,
    lines: [{ unit_price: "1333.00" }],
  });
  expect(JSON.parse(String(submit.mock.calls[1][1]?.body))).toMatchObject({
    paid_on: input.paidOn,
    mark_document_as_paid: true,
    send_thank_you_email: false,
  });
  expect(await listInvoices(host, 10)).toMatchObject([
    { seatId: 12, paid: true, canIssue: false, url: "https://app.fakturoid.cz/example/invoices/45" },
    { seatId: 13, canIssue: true },
  ]);
});

it("rejects other organizers, other bookings, and unrelated seats before contacting Fakturoid", async () => {
  await expect(previewInvoice({ ...host, id: 7 }, target)).rejects.toMatchObject({ code: "forbidden_error" });
  await expect(previewInvoice(host, { ...target, seatId: null })).rejects.toThrow("fakturoid_stale");
  await db.booking.update({ where: { id: 10 }, data: { userId: 7 } });
  await expect(previewInvoice(host, target)).rejects.toMatchObject({
    code: "booking_not_found_error",
  });
  expect(request).not.toHaveBeenCalled();
});

it("never attributes one attendee's card payment to another attendee", async () => {
  await db.payment.create({
    data: {
      bookingId: 10,
      uid: "test-payment",
      externalId: "test-charge",
      amount: 50000,
      currency: "czk",
      fee: 0,
      success: true,
      refunded: false,
      data: { metadata: { bookerEmail: "client@example.org" } },
    },
  });
  expect(await previewInvoice(host, { ...target, seatId: 13 })).toMatchObject({
    amount: 1250,
    source: "estimate",
  });
});

it("retains the invoice link if payment recording fails", async () => {
  const input = await approval();
  submit
    .mockResolvedValueOnce(Response.json(created, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_payment_check");
  expect((await listInvoices(host, 10))[0]).toMatchObject({
    number: "2027-01",
    paid: false,
    canIssue: false,
  });
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_duplicate");
});

it("allows a corrected submission after rejection but blocks another invoice after a timeout", async () => {
  const input = await approval();
  submit
    .mockResolvedValueOnce(new Response(null, { status: 422 }))
    .mockRejectedValueOnce(new Error("timeout"));
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_rejected");
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_check_status");
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_duplicate");
  lookup.mockReturnValueOnce(Response.json([{ ...created, status: "paid" }]));
  expect((await listInvoices(host, 10))[0]).toMatchObject({ number: "2027-01", paid: true, canIssue: false });
  expect(submit).toHaveBeenCalledTimes(2);
});

it("links an existing Fakturoid reference instead of issuing or paying it twice", async () => {
  const input = await approval();
  lookup.mockReturnValueOnce(Response.json([{ ...created, status: "paid" }]));
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_duplicate");
  expect((await listInvoices(host, 10))[0]).toMatchObject({ number: "2027-01", paid: true, canIssue: false });
  expect(submit).not.toHaveBeenCalled();
});

it("uses the seat's full-price option for an estimate and creates a missing contact only after review", async () => {
  const seat = { bookingId: 10, seatId: 13 };
  await db.eventType.update({
    where: { id: 1 },
    data: {
      bookingFields: [
        {
          name: "paymentChoice",
          type: "select",
          label: "Price",
          required: true,
          options: [{ value: "full", label: "In full", price: 500 }],
        },
      ],
    },
  });
  await db.bookingSeat.update({
    where: { id: 13 },
    data: { data: { responses: { paymentChoice: "full" } } },
  });
  const draft = await previewInvoice(host, seat);
  expect(draft).toMatchObject({ amount: 1750, source: "estimate", email: "other@example.org" });
  expect(submit).not.toHaveBeenCalled();
  submit
    .mockResolvedValueOnce(Response.json({ id: 42, name: "Booker" }, { status: 201 }))
    .mockResolvedValueOnce(
      Response.json(
        { ...created, custom_id: "cal-seat-13", total: "1750", remaining_amount: "1750" },
        { status: 201 }
      )
    );
  await issuePaidInvoice(
    host,
    issueInvoice.parse({
      ...seat,
      ...draft,
      paymentReceived: true,
      issuedOn: draft.today,
      paidOn: draft.today,
    })
  );
  expect(submit.mock.calls[0][0]).toBe("https://app.fakturoid.cz/api/v3/accounts/example/subjects.json");
  expect(JSON.parse(String(submit.mock.calls[1][1]?.body))).toMatchObject({
    subject_id: 42,
    custom_id: "cal-seat-13",
  });
});

it("uses the primary booker's payment, not the guest or current event price, for private bookings", async () => {
  await db.eventType.update({ where: { id: 1 }, data: { seatsPerTimeSlot: null } });
  await db.bookingSeat.deleteMany({ where: { bookingId: 10 } });
  await db.booking.update({ where: { id: 10 }, data: { responses: { email: "other@example.org" } } });
  await db.payment.create({
    data: {
      bookingId: 10,
      uid: "test-payment",
      externalId: "test-charge",
      amount: 200050,
      currency: "czk",
      fee: 0,
      success: true,
      refunded: false,
      data: {},
      appId: "paypal",
    },
  });
  const row = { bookingId: 10, seatId: null };
  expect(await listInvoices(host, 10)).toHaveLength(1);
  const draft = await previewInvoice(host, row);
  expect(draft).toMatchObject({
    email: "other@example.org",
    amount: 2000.5,
    method: "paypal",
    source: "payment",
  });
  await db.booking.update({ where: { id: 10 }, data: { startTime: new Date("2027-02-01T10:00Z") } });
  const input = issueInvoice.parse({
    ...row,
    ...draft,
    issuedOn: draft.today,
    paidOn: draft.today,
    paymentReceived: true,
  });
  await expect(issuePaidInvoice(host, input)).rejects.toThrow("fakturoid_stale");
  expect(submit).not.toHaveBeenCalled();
});
