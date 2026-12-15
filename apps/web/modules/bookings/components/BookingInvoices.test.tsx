import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { BookingInvoiceListProvider, BookingInvoiceRow, BookingInvoices } from "./BookingInvoices";

const { mutate, preview } = vi.hoisted(() => ({
  mutate: vi.fn(),
  preview: vi.fn(() => ({
    data: {
      name: "Customer",
      email: "customer@example.org",
      description: "Workshop",
      amount: 1250,
      source: "transfer",
      method: "bank",
      today: "2027-01-16",
      revision: "a".repeat(64),
    },
  })),
}));

const { detail, page, refreshPage, refreshDetail } = vi.hoisted(() => {
  const open = { name: "Customer", seatId: 12, canIssue: true };
  const paid = {
    name: "Other",
    seatId: 13,
    number: "2027-1",
    paid: true,
    url: "https://app.fakturoid.cz/example/invoices/1",
  };
  return {
    detail: vi.fn(() => ({ data: [open, paid] })),
    page: vi.fn(() => ({ data: { 10: [open, paid], 11: [{ ...open, seatId: null }], 12: [paid] } })),
    refreshPage: vi.fn(),
    refreshDetail: vi.fn(),
  };
});

vi.mock("@calcom/lib/hooks/useLocale", () => ({
  useLocale: () => ({
    t: (key: string, values: { issued: number; total: number }) =>
      key === "fakturoid_progress" ? `${values.issued} of ${values.total} invoiced` : key,
  }),
}));
vi.mock("@calcom/trpc/react", () => ({
  trpc: {
    useUtils: () => ({
      viewer: {
        bookings: {
          fakturoidInvoices: { invalidate: refreshDetail },
          fakturoidInvoicesForBookings: { invalidate: refreshPage },
        },
      },
    }),
    viewer: {
      bookings: {
        fakturoidInvoices: { useQuery: detail },
        fakturoidInvoicesForBookings: { useQuery: page },
        fakturoidPreview: { useQuery: preview },
        issueFakturoidInvoice: {
          useMutation: ({ onSettled }: { onSettled: () => Promise<void> }) => ({
            mutate: (input: unknown) => {
              mutate(input);
              void onSettled();
            },
          }),
        },
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it("uses one page query and opens review directly from the unbilled private booking", () => {
  render(
    <BookingInvoiceListProvider bookingIds={[11, 12]}>
      <BookingInvoiceRow bookingId={11} />
      <BookingInvoiceRow bookingId={12} />
    </BookingInvoiceListProvider>
  );
  expect(page).toHaveBeenCalledTimes(1);
  expect(detail).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(screen.getByText("fakturoid_not_issued")).toBeInTheDocument();
  expect(screen.getByText("paid")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /fakturoid_open/ })).toHaveAttribute(
    "href",
    "https://app.fakturoid.cz/example/invoices/1"
  );
  fireEvent.click(screen.getByRole("button", { name: "fakturoid_issue" }));
  expect(preview).toHaveBeenCalledWith({ bookingId: 11, seatId: null }, expect.anything());
  expect(mutate).not.toHaveBeenCalled();
});

it("summarizes group bookings and lets the host review only the remaining seat", () => {
  render(
    <BookingInvoiceListProvider bookingIds={[10]}>
      <BookingInvoiceRow bookingId={10} />
    </BookingInvoiceListProvider>
  );
  expect(screen.getByText("1 of 2 invoiced")).toBeInTheDocument();
  expect(screen.queryByText("Customer")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "fakturoid_invoices", expanded: false }));
  expect(screen.getByText("Other")).toBeInTheDocument();
  expect(screen.getByText("Customer")).toBeInTheDocument();
  expect(detail).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "fakturoid_issue" }));
  expect(preview).toHaveBeenCalledWith({ bookingId: 10, seatId: 12 }, expect.anything());
  expect(mutate).not.toHaveBeenCalled();
});

it("only issues the selected unbilled seat after explicit receipt confirmation", async () => {
  render(<BookingInvoices bookingId={10} />);
  expect(preview).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: /fakturoid_open/ })).toHaveAttribute(
    "href",
    "https://app.fakturoid.cz/example/invoices/1"
  );
  const open = screen.getByRole("button", { name: "fakturoid_issue" });
  fireEvent.click(open);
  expect(screen.getByDisplayValue("Customer")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "cancel" }));
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(open);
  const confirm = screen.getByRole("button", { name: "fakturoid_confirm" });
  fireEvent.click(confirm);
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByDisplayValue("1250"), { target: { value: "1200.50" } });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(confirm);
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({ bookingId: 10, seatId: 12, amount: 1200.5, paymentReceived: true })
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(refreshDetail).toHaveBeenCalledWith({ bookingId: 10 });
  expect(refreshPage).toHaveBeenCalledTimes(1);
});
