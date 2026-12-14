CREATE TABLE "public"."FakturoidInvoice" (
    "reference" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "invoiceId" INTEGER,
    "number" TEXT,
    "paid" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FakturoidInvoice_pkey" PRIMARY KEY ("reference")
);

CREATE UNIQUE INDEX "FakturoidInvoice_account_invoiceId_key" ON "public"."FakturoidInvoice"("account", "invoiceId");
