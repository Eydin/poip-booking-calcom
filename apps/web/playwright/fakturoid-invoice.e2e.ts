import process from "node:process";
import type { Page } from "@playwright/test";
import { expect, mergeTests } from "@playwright/test";
import type { NextFixture } from "next/experimental/testmode/playwright";
import { test as nextTest } from "next/experimental/testmode/playwright";
import { z } from "zod";
import { test as fixtures } from "./lib/fixtures";

const test = mergeTests(fixtures, nextTest);
const account = "cal-playwright";

function mockFakturoid(next: NextFixture, bookingId: number) {
  const reference = `cal-booking-${bookingId}`;
  const number = `TEST-${bookingId}`;
  const invoiceId = bookingId + 100_000;
  const api = `/api/v3/accounts/${account}`;
  const invoices: unknown[] = [];
  const payments: unknown[] = [];
  const unexpected: string[] = [];

  // Only Fakturoid is simulated. Next handles the real authenticated tRPC requests and database writes.
  next.onFetch(async (request) => {
    const url = new URL(request.url);
    if (url.origin !== "https://app.fakturoid.cz") return "continue";
    const endpoint = `${request.method} ${url.pathname}`;
    switch (endpoint) {
      case "POST /api/v3/oauth/token":
        return Response.json({ access_token: "test-only" });
      case `GET ${api}/account.json`:
        return Response.json({ name: "Playwright issuer", currency: "CZK", vat_mode: "non_vat_payer" });
      case `GET ${api}/subjects/search.json`:
        return Response.json([{ id: 8, name: "Test customer", email: "attendee@example.com" }]);
      case `GET ${api}/invoices.json`:
        return Response.json([]);
      case `POST ${api}/invoices.json`:
        invoices.push(await request.json());
        return Response.json(
          {
            id: invoiceId,
            number,
            custom_id: reference,
            status: "open",
            currency: "CZK",
            total: "1250.00",
            remaining_amount: "1250.00",
            payments: [],
          },
          { status: 201 }
        );
      case `POST ${api}/invoices/${invoiceId}/payments.json`: {
        const body: unknown = await request.json();
        payments.push(body);
        const { paid_on } = z.object({ paid_on: z.string().date() }).parse(body);
        return Response.json({ id: 1, currency: "CZK", amount: "1250.00", paid_on }, { status: 201 });
      }
      default:
        unexpected.push(endpoint);
        return "abort";
    }
  });
  return { reference, invoiceId, number, invoices, payments, unexpected };
}

test.afterEach(({ users }) => users.deleteAll());

test("issuing a paid invoice from Bookings survives reload and prevents a second issue", async ({
  page,
  next,
  users,
  bookings,
  prisma,
}) => {
  const user = await users.create({
    fixtureUserId: z.coerce.number().int().positive().parse(process.env.PLAYWRIGHT_FAKTUROID_USER_ID),
    overrideDefaultEventTypes: true,
    eventTypes: [
      { title: "Invoice test workshop", slug: "invoice-test", length: 60, price: 125000, currency: "czk" },
    ],
  });
  const booking = await bookings.create(user.id, user.username, user.eventTypes[0].id, {
    title: "Invoice test workshop",
  });
  const { reference, invoiceId, number, invoices, payments, unexpected } = mockFakturoid(next, booking.id);

  const row = (tab: Page) => tab.locator(`[data-testid="booking-item"][data-booking-uid="${booking.uid}"]`);
  const review = async (tab: Page) => {
    await tab.goto("/bookings/upcoming");
    await expect(row(tab).getByText("Not issued through Cal.com")).toBeVisible();
    await row(tab).getByRole("button", { name: "Issue invoice" }).click();
    const dialog = tab.getByRole("dialog", { name: "Review invoice and payment" });
    await expect(dialog.getByText("Issued by Playwright issuer")).toBeVisible();
    await expect(dialog.getByLabel("Bill to")).toHaveValue("Test customer");
    await expect(dialog.getByLabel("Total (CZK, 0% VAT)")).toHaveValue("1250");
    await dialog.getByRole("checkbox", { name: /I received this amount/ }).check();
    return dialog.getByRole("button", { name: "Confirm and issue" });
  };
  const expectIssued = async (tab: Page) => {
    await expect(row(tab).getByText(`Issued · ${number}`)).toBeVisible();
    await expect(row(tab).getByText("Paid", { exact: true })).toBeVisible();
    await expect(row(tab).getByRole("link", { name: "Open in Fakturoid" })).toHaveAttribute(
      "href",
      `https://app.fakturoid.cz/${account}/invoices/${invoiceId}`
    );
    await expect(row(tab).getByRole("button", { name: "Issue invoice" })).toHaveCount(0);
  };

  try {
    await user.apiLogin();
    const staleTab = await page.context().newPage();
    const confirm = await review(page);
    const staleConfirm = await review(staleTab);
    expect(invoices).toHaveLength(0);
    expect(payments).toHaveLength(0);
    await confirm.click();
    await expectIssued(page);
    await page.reload();
    await expectIssued(page);

    // A second tab still has an approved preview from before the first submission.
    const duplicate = staleTab.waitForResponse(
      (response) => response.request().method() === "POST" && response.url().includes("issueFakturoidInvoice")
    );
    await staleConfirm.click();
    const conflict = await duplicate;
    expect(conflict.status()).toBe(409);
    await expect(staleTab.getByText("An invoice has already been requested.")).toBeVisible();
    await expectIssued(staleTab);
    expect(unexpected).toEqual([]);
    expect(invoices).toEqual([
      expect.objectContaining({
        custom_id: reference,
        subject_id: 8,
        currency: "CZK",
        lines: [expect.objectContaining({ unit_price: "1250.00" })],
      }),
    ]);
    expect(payments).toEqual([
      expect.objectContaining({
        amount: "1250.00",
        mark_document_as_paid: true,
        send_thank_you_email: false,
      }),
    ]);
  } finally {
    await prisma.fakturoidInvoice.deleteMany({ where: { reference, account } });
  }
});
