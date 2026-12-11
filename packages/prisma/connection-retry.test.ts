import { Client, Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetryingPool, RetryingPrismaPg } from "./connection-retry";

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

function stubCheckout(...errors: Error[]) {
  const client = Object.assign(new Client(), { release: vi.fn() });
  const checkout = vi.spyOn(Pool.prototype, "connect").mockImplementation((callback) => {
    const error = errors.shift();
    callback(error, error ? undefined : client, client.release);
  });
  return { client, checkout };
}

describe("PostgreSQL connection retry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    pgError(
      "XX000",
      "The endpoint is taking longer than expected to become active. Please wait a moment and try again."
    ),
    pgError(
      "08P01",
      "server login has been failing, cached error: server conn crashed? (server_login_retry)"
    ),
    pgError("ECONNREFUSED", "connect ECONNREFUSED"),
    new Error("Connection terminated unexpectedly"),
  ])("delays then acquires a connection after $message", async (error) => {
    const { checkout, client } = stubCheckout(error);
    const connection = new RetryingPool().connect();

    await vi.advanceTimersByTimeAsync(999);
    expect(checkout).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(checkout).toHaveBeenCalledTimes(2);
    await expect(connection).resolves.toBe(client);
  });

  it("returns the second checkout failure without dispatching the write or retrying again", async () => {
    const first = pgError("57P03", "database system is starting up");
    const last = pgError("ECONNRESET", "connection reset");
    const { checkout, client } = stubCheckout(first, last);
    const query = vi.spyOn(client, "query");
    const result = expect(new RetryingPool().query("INSERT INTO jobs DEFAULT VALUES")).rejects.toBe(last);

    await vi.runAllTimersAsync();
    await result;
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(query).not.toHaveBeenCalled();
  });

  it("dispatches a write once after a successful retry and never replays an ambiguous result", async () => {
    const { checkout, client } = stubCheckout(pgError("ETIMEDOUT", "connection timed out"));
    const lostResponse = pgError("ECONNRESET", "connection lost after dispatch");
    const query = vi.spyOn(client, "query").mockImplementation(() => {
      throw lostResponse;
    });
    const result = expect(new RetryingPool().query("INSERT INTO jobs DEFAULT VALUES")).rejects.toBe(
      lostResponse
    );

    await vi.runAllTimersAsync();
    await result;
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(lostResponse);
  });

  it.each([
    pgError("28P01", "password authentication failed"),
    pgError("XX000", "unexpected internal error"),
    pgError("08P01", "protocol violation"),
  ])("does not retry unrelated checkout error $message", async (error) => {
    const { checkout } = stubCheckout(error);
    const result = expect(new RetryingPool().connect()).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await result;
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it("does not open a new connection during shutdown", async () => {
    const error = pgError("ECONNREFUSED", "connection refused");
    const { checkout } = stubCheckout(error);
    const pool = new RetryingPool();
    const result = expect(pool.connect()).rejects.toBe(error);
    await pool.end();
    await vi.runAllTimersAsync();
    await result;
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it("handles socket errors on leased clients without accumulating listeners across checkouts", () => {
    const pool = new RetryingPool();
    const client = Object.assign(new Client(), { release: vi.fn() });
    const disconnect = new Error("Connection terminated unexpectedly");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    for (let i = 0; i < 2; i++) {
      pool.emit("acquire", client);
      client.emit("error", disconnect);
      pool.emit("release", disconnect, client);
    }

    expect(log).toHaveBeenCalledTimes(2);
    expect(client.listenerCount("error")).toBe(0);
  });

  it("preserves Prisma pool ownership across disconnect and reconnect", async () => {
    const factory = new RetryingPrismaPg({});
    const first = await factory.connect();
    const firstPool = first.underlyingDriver();
    expect(firstPool).toBeInstanceOf(RetryingPool);
    await first.dispose();
    expect(firstPool.ended).toBe(true);

    const second = await factory.connect();
    expect(second.underlyingDriver()).not.toBe(firstPool);
    await second.dispose();

    const external = new RetryingPool();
    const borrowed = await new RetryingPrismaPg(external).connect();
    expect(borrowed.underlyingDriver()).toBe(external);
    await borrowed.dispose();
    expect(external.ended).toBe(false);
    await external.end();
  });
});
