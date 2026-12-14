"use client";

import type { InvoiceTarget } from "@calcom/features/bookings/lib/fakturoidInvoice";
import { invoiceMethod, issueInvoice } from "@calcom/features/bookings/lib/fakturoidInvoice";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import { Badge } from "@calcom/ui/components/badge";
import { Button } from "@calcom/ui/components/button";
import { Dialog, DialogContent, DialogFooter } from "@calcom/ui/components/dialog";
import { CheckboxField, inputStyles, TextField } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import { useState } from "react";

function BookingInvoices({ bookingId }: { bookingId: number }) {
  const { t } = useLocale();
  const [target, setTarget] = useState<InvoiceTarget>();
  const invoices = trpc.viewer.bookings.fakturoidInvoices.useQuery({ bookingId });
  if (invoices.isError) {
    return (
      <div role="alert">
        {t("fakturoid_status_error")}{" "}
        <Button size="sm" color="secondary" onClick={() => invoices.refetch()}>
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (!invoices.data?.length) return null;

  return (
    <section className="space-y-2 text-left text-default text-sm">
      <h3 className="font-medium text-emphasis">{t("fakturoid_invoices")}</h3>
      {invoices.data.map(({ seatId, name, email, url, number, paid, canIssue }) => (
        <div
          key={seatId ?? "booking"}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-subtle p-3">
          <div className="min-w-0 space-y-1">
            <p className="truncate font-medium text-emphasis">{name}</p>
            {invoices.data.length > 1 && <p className="break-words text-subtle text-xs">{email}</p>}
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
            <Button color="secondary" size="sm" onClick={() => setTarget({ bookingId, seatId })}>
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
      await utils.viewer.bookings.fakturoidInvoices.invalidate({ bookingId: target.bookingId });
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
      <DialogContent title={t("fakturoid_review")} enableOverflow preventCloseOnOutsideClick>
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

export { BookingInvoices };
