import { PrismaPg } from "@prisma/adapter-pg";
import { Pool, type PoolClient, type PoolConfig } from "pg";

type CheckoutCallback = Parameters<Pool["connect"]>[0];

const transientCodes: ReadonlySet<string> = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "08001",
  "08006",
  "57P01",
  "57P02",
  "57P03",
]);

function isTransientCheckoutError(error?: NodeJS.ErrnoException): error is NodeJS.ErrnoException {
  if (!error) return false;
  if (!error.code) {
    return (
      error.message === "Connection terminated unexpectedly" ||
      error.message === "Connection terminated due to connection timeout"
    );
  }

  return (
    transientCodes.has(error.code) ||
    (error.code === "XX000" &&
      error.message.includes("endpoint is taking longer than expected to become active")) ||
    (error.code === "08P01" && error.message.includes("server_login_retry"))
  );
}

function reportLostConnection(error: NodeJS.ErrnoException): void {
  console.error("Lost PostgreSQL connection", { code: error.code, name: error.name });
}

export class RetryingPool extends Pool {
  constructor(config?: PoolConfig) {
    super(config);
    this.on("error", reportLostConnection);
    // pg also emits 'error' when it rejects an in-flight query. An unhandled event would crash Kysely callers.
    this.on("acquire", (client) => client.on("error", reportLostConnection));
    this.on("release", (_error, client) => client.removeListener("error", reportLostConnection));
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: CheckoutCallback): void;
  override connect(callback?: CheckoutCallback): Promise<PoolClient> | undefined {
    if (!callback) {
      return new Promise<PoolClient>((resolve, reject) => {
        this.connect((error, client) => {
          if (error || !client) return reject(error ?? new Error("PostgreSQL checkout returned no client"));
          resolve(client);
        });
      });
    }

    // Both pool.query() and transactions acquire a client here. Never replay SQL or COMMIT.
    super.connect((...args) => {
      const [error] = args;
      if (this.ending || !isTransientCheckoutError(error)) return callback(...args);

      const delayMs = 1_000 + Math.floor(Math.random() * 250);
      console.warn("Retrying PostgreSQL connection checkout", { code: error.code, delayMs });
      setTimeout(() => {
        if (this.ending) return callback(...args);
        super.connect(callback);
      }, delayMs);
    });
  }
}

export class RetryingPrismaPg extends PrismaPg {
  constructor(private readonly poolOrConfig: RetryingPool | PoolConfig) {
    super(poolOrConfig);
  }

  override connect(): ReturnType<PrismaPg["connect"]> {
    if (this.poolOrConfig instanceof RetryingPool) return super.connect();

    // Prisma owns config-based pools; a reconnect after $disconnect needs a fresh pool.
    return new PrismaPg(new RetryingPool(this.poolOrConfig), { disposeExternalPool: true }).connect();
  }
}
