import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { BookingInvoices } from "./BookingInvoices";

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

vi.mock("@calcom/lib/hooks/useLocale", () => ({ useLocale: () => ({ t: (key: string) => key }) }));
vi.mock("@calcom/trpc/react", () => ({
  trpc: {
    useUtils: () => ({}),
    viewer: {
      bookings: {
        fakturoidInvoices: {
          useQuery: () => ({
            data: [
              { name: "Customer", seatId: 12, canIssue: true },
              {
                name: "Other",
                seatId: 13,
                number: "2027-1",
                paid: true,
                url: "https://app.fakturoid.cz/example/invoices/1",
              },
            ],
          }),
        },
        fakturoidPreview: { useQuery: preview },
        issueFakturoidInvoice: { useMutation: () => ({ mutate }) },
      },
    },
  },
}));

it("only issues the selected unbilled seat after explicit receipt confirmation", () => {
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
});
