"use client";

import type { InvoiceTarget } from "@calcom/features/bookings/lib/fakturoidInvoice";
import { invoiceMethod, issueInvoice } from "@calcom/features/bookings/lib/fakturoidInvoice";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import classNames from "@calcom/ui/classNames";
import { Badge } from "@calcom/ui/components/badge";
import { Button } from "@calcom/ui/components/button";
import { Dialog, DialogContent, DialogFooter } from "@calcom/ui/components/dialog";
import { CheckboxField, inputStyles, TextField } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import type { ReactNode } from "react";
import { createContext, useContext, useState } from "react";

type Bookings = RouterOutputs["viewer"]["bookings"];
const InvoiceListContext = createContext<Bookings["fakturoidInvoicesForBookings"]>(null);

function InvoiceError({ retry }: { retry: () => void }) {
  const { t } = useLocale();
  return (
    <div role="alert" className="text-error text-sm">
      {t("fakturoid_status_error")}{" "}
      <Button size="sm" color="secondary" onClick={retry}>
        {t("retry")}
      </Button>
    </div>
  );
}

function BookingInvoiceListProvider({ bookingIds, children }: { bookingIds: number[]; children: ReactNode }) {
  const invoices = trpc.viewer.bookings.fakturoidInvoicesForBookings.useQuery(
    { bookingIds },
    { enabled: bookingIds.length > 0 }
  );
  return (
    <InvoiceListContext.Provider value={invoices.isError ? null : (invoices.data ?? null)}>
      {invoices.isError && <InvoiceError retry={() => invoices.refetch()} />}
      {children}
    </InvoiceListContext.Provider>
  );
}

function BookingInvoiceRow({ bookingId }: { bookingId: number }) {
  const invoices = useContext(InvoiceListContext)?.[bookingId];
  if (!invoices?.length) return null;
  return <InvoicePanel bookingId={bookingId} invoices={invoices} compact />;
}

function BookingInvoices({ bookingId }: { bookingId: number }) {
  const invoices = trpc.viewer.bookings.fakturoidInvoices.useQuery({ bookingId });
  if (invoices.isError) return <InvoiceError retry={() => invoices.refetch()} />;
  if (!invoices.data?.length) return null;
  return <InvoicePanel bookingId={bookingId} invoices={invoices.data} />;
}

function InvoicePanel({
  bookingId,
  invoices,
  compact = false,
}: {
  bookingId: number;
  invoices: Bookings["fakturoidInvoices"];
  compact?: boolean;
}) {
  const { t } = useLocale();
  const [target, setTarget] = useState<InvoiceTarget>();
  const [expanded, setExpanded] = useState(false);
  const inline = compact && invoices.length === 1;
  const grouped = compact && invoices.length > 1;
  const visibleInvoices = grouped && !expanded ? [] : invoices;

  return (
    <section aria-label={t("fakturoid_invoices")} className="space-y-2 text-left text-default text-sm">
      {!compact && <h3 className="font-medium text-emphasis">{t("fakturoid_invoices")}</h3>}
      {grouped && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={invoices.every((invoice) => invoice.paid) ? "green" : "gray"}>
            {t("fakturoid_progress", {
              issued: invoices.filter((invoice) => invoice.number).length,
              total: invoices.length,
            })}
          </Badge>
          {invoices.some((invoice) => invoice.url && !invoice.paid) && (
            <Badge variant="orange">{t("fakturoid_needs_review")}</Badge>
          )}
          <Button
            type="button"
            color="secondary"
            size="sm"
            aria-expanded={expanded}
            EndIcon={expanded ? "chevron-up" : "chevron-down"}
            onClick={() => setExpanded(!expanded)}>
            {t("fakturoid_invoices")}
          </Button>
        </div>
      )}
      {visibleInvoices.map(({ seatId, name, email, url, number, paid, canIssue }) => (
        <div
          key={seatId ?? "booking"}
          className={classNames(
            "flex flex-wrap items-center gap-2",
            !inline && "justify-between rounded-lg border border-subtle p-3"
          )}>
          <div className={inline ? "flex flex-wrap items-center gap-1.5" : "min-w-0 space-y-1"}>
            {!inline && <p className="truncate font-medium text-emphasis">{name}</p>}
            {invoices.length > 1 && <p className="break-words text-subtle text-xs">{email}</p>}
            {url ? (
              <Badge variant={paid ? "green" : "orange"}>
                {number ? t("fakturoid_issued", { number }) : t("fakturoid_pending")}
              </Badge>
            ) : (
              <Badge variant="gray">{t("fakturoid_not_issued")}</Badge>
            )}
            {number && <p className="text-subtle text-xs">{t(paid ? "paid" : "fakturoid_payment_check")}</p>}
          </div>
          {url && (
            <Button
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              color="secondary"
              size="sm"
              EndIcon="external-link">
              {t("fakturoid_open")}
            </Button>
          )}
          {canIssue && (
            <Button
              type="button"
              color="secondary"
              size="sm"
              onClick={() => setTarget({ bookingId, seatId })}>
              {t("fakturoid_issue")}
            </Button>
          )}
        </div>
      ))}
      {target && <InvoiceReview target={target} close={() => setTarget(undefined)} />}
    </section>
  );
}

function InvoiceReview({ target, close }: { target: InvoiceTarget; close: () => void }) {
  const { t } = useLocale();
  const utils = trpc.useUtils();
  const preview = trpc.viewer.bookings.fakturoidPreview.useQuery(target, {
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const issue = trpc.viewer.bookings.issueFakturoidInvoice.useMutation({
    retry: false,
    onSuccess: () => showToast(t("fakturoid_complete"), "success"),
    onError: (error) =>
      showToast(
        t(error.message.startsWith("fakturoid_") ? error.message : "fakturoid_check_status"),
        "error"
      ),
    onSettled: async () => {
      await Promise.all([
        utils.viewer.bookings.fakturoidInvoices.invalidate({ bookingId: target.bookingId }),
        utils.viewer.bookings.fakturoidInvoicesForBookings.invalidate(),
      ]);
      close();
    },
  });
  const draft = preview.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !issue.isPending) close();
      }}>
      <DialogContent
        title={t("fakturoid_review")}
        aria-label={t("fakturoid_review")}
        enableOverflow
        preventCloseOnOutsideClick>
        {preview.isPending && <p role="status">{t("loading")}</p>}
        {preview.isError && (
          <p role="alert">
            {t(
              preview.error.message.startsWith("fakturoid_") ? preview.error.message : "fakturoid_unavailable"
            )}
          </p>
        )}
        {draft && !preview.isError && (
          <form
            id="fakturoid-review"
            key={draft.revision}
            className="space-y-3 text-default text-sm"
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              const input = issueInvoice.safeParse({
                ...target,
                revision: draft.revision,
                name: fields.get("name"),
                description: fields.get("description"),
                amount: Number(fields.get("amount")),
                method: fields.get("method"),
                issuedOn: fields.get("issuedOn"),
                paidOn: fields.get("paidOn"),
                paymentReceived: fields.has("paymentReceived"),
              });
              if (!input.success) return showToast(t("fakturoid_invalid"), "error");
              if (!issue.isPending) issue.mutate(input.data);
            }}>
            <p>{t("fakturoid_seller", { name: draft.issuer })}</p>
            <TextField
              name="name"
              label={t("fakturoid_customer")}
              defaultValue={draft.name}
              required
              minLength={2}
              maxLength={200}
            />
            <p className="break-words text-subtle">
              {draft.email}
              <br />
              {draft.billingDetails ?? t("fakturoid_new_contact")}
            </p>
            <TextField
              name="description"
              label={t("description")}
              defaultValue={draft.description}
              required
              maxLength={500}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                type="number"
                name="amount"
                label={t("fakturoid_total", { currency: draft.currency, rate: draft.vatRate })}
                defaultValue={draft.amount || ""}
                min="0.01"
                step="0.01"
                required
              />
              <label className="block font-medium text-emphasis">
                {t("payment_method")}
                <select className={`${inputStyles()} mt-1 w-full`} name="method" defaultValue={draft.method}>
                  {invoiceMethod.options.map((method) => (
                    <option key={method} value={method}>
                      {t(`fakturoid_${method}`)}
                    </option>
                  ))}
                </select>
              </label>
              {["issuedOn", "paidOn"].map((field) => (
                <TextField
                  key={field}
                  name={field}
                  label={t(field === "issuedOn" ? "fakturoid_issued_on" : "fakturoid_paid_on")}
                  type="date"
                  defaultValue={draft.today}
                  max={draft.today}
                  required
                />
              ))}
            </div>
            {draft.source !== "payment" && <p className="text-attention">{t(`fakturoid_${draft.source}`)}</p>}
            <CheckboxField name="paymentReceived" description={t("fakturoid_confirm_receipt")} required />
          </form>
        )}
        <DialogFooter>
          <Button color="secondary" disabled={issue.isPending} onClick={close}>
            {t("cancel")}
          </Button>
          {draft && !preview.isError && (
            <Button type="submit" form="fakturoid-review" loading={issue.isPending}>
              {t("fakturoid_confirm")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export { BookingInvoiceListProvider, BookingInvoiceRow, BookingInvoices };
