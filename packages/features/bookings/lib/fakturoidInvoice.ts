import { z } from "zod";

export const invoiceBooking = z.object({ bookingId: z.number().int().positive() });
export const invoicePage = z.object({ bookingIds: invoiceBooking.shape.bookingId.array().min(1).max(100) });
export const invoiceTarget = invoiceBooking.extend({ seatId: z.number().int().positive().nullable() });
export const invoiceMethod = z.enum(["bank", "card", "paypal", "cash"]);
export const issueInvoice = invoiceTarget.extend({
  revision: z.string().length(64),
  name: z.string().trim().min(2).max(200),
  description: z.string().trim().min(1).max(500),
  amount: z.number().positive().max(999999999.99).multipleOf(0.01),
  method: invoiceMethod,
  issuedOn: z.string().date(),
  paidOn: z.string().date(),
  paymentReceived: z.literal(true),
});

export type InvoiceTarget = z.infer<typeof invoiceTarget>;
export type IssueInvoice = z.infer<typeof issueInvoice>;
