import { describe, expect, it } from "vitest";
import { createKeyedLock, execLock, syncLock, withKeyedLock } from "./sandbox-locks.js";

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("createKeyedLock", () => {
  it("grants the lock FIFO per key", async () => {
    const lock = createKeyedLock();
    const events: string[] = [];
    const r1 = await lock.acquire("k");
    const p2 = lock.acquire("k").then((r) => {
      events.push("2");
      return r;
    });
    const p3 = lock.acquire("k").then((r) => {
      events.push("3");
      return r;
    });
    await tick();
    expect(events).toEqual([]); // both blocked while r1 held
    r1();
    const r2 = await p2;
    await tick();
    expect(events).toEqual(["2"]); // 3 still blocked
    r2();
    const r3 = await p3;
    expect(events).toEqual(["2", "3"]);
    r3();
  });

  it("keys are independent", async () => {
    const lock = createKeyedLock();
    const rA = await lock.acquire("a");
    const rB = await lock.acquire("b"); // resolves without waiting on "a"
    rA();
    rB();
  });

  it("release is idempotent (double release does not free the next holder's slot)", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    r1();
    const r2 = await lock.acquire("k");
    r1(); // stale double-release: must be a no-op
    let third = false;
    const p3 = lock.acquire("k").then((r) => {
      third = true;
      return r;
    });
    await tick();
    expect(third).toBe(false); // still held by r2
    r2();
    (await p3)();
  });

  it("drops the map entry once the chain drains", async () => {
    const lock = createKeyedLock();
    const r = await lock.acquire("k");
    expect(lock.size()).toBe(1);
    r();
    await tick();
    expect(lock.size()).toBe(0);
  });
});

describe("withKeyedLock", () => {
  it("holds the lock for the duration of fn and passes args/result through", async () => {
    const lock = createKeyedLock();
    let resolveFn!: () => void;
    const gate = new Promise<void>((r) => {
      resolveFn = r;
    });
    const wrapped = withKeyedLock(lock, "k", async (x: number) => {
      await gate;
      return x * 2;
    });
    const p = wrapped(21);
    await tick();
    let acquired = false;
    const waiter = lock.acquire("k").then((r) => {
      acquired = true;
      return r;
    });
    await tick();
    expect(acquired).toBe(false); // held while fn runs
    resolveFn();
    await expect(p).resolves.toBe(42);
    (await waiter)();
  });

  it("releases on fn rejection", async () => {
    const lock = createKeyedLock();
    const wrapped = withKeyedLock(lock, "k", async () => {
      throw new Error("boom");
    });
    await expect(wrapped()).rejects.toThrow("boom");
    (await lock.acquire("k"))(); // acquirable again
  });
});

describe("steal (stealAfterMs)", () => {
  it("force-releases a leaked holder after the timeout and grants the waiter", async () => {
    const lock = createKeyedLock();
    const events: string[] = [];
    await lock.acquire("k"); // leaked: never released
    const r = await lock.acquire("k", { stealAfterMs: 20, onSteal: () => events.push("steal") });
    expect(events).toEqual(["steal"]);
    r();
    await tick();
    expect(lock.size()).toBe(0); // stale segment did not linger
  });

  it("does not steal when the holder releases in time", async () => {
    const lock = createKeyedLock();
    let stole = false;
    const r1 = await lock.acquire("k");
    const p = lock.acquire("k", {
      stealAfterMs: 1000,
      onSteal: () => {
        stole = true;
      },
    });
    r1();
    const r2 = await p;
    expect(stole).toBe(false);
    r2();
  });

  it("stolen holder's own release becomes a no-op", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    const r2 = await lock.acquire("k", { stealAfterMs: 20 }); // steals from r1
    let third = false;
    const p3 = lock.acquire("k").then((r) => {
      third = true;
      return r;
    });
    r1(); // stale — must not unblock p3
    await tick();
    expect(third).toBe(false); // still held by the stealer
    r2();
    (await p3)();
  });

  it("re-arms per blocker: steals successive leaked holders", async () => {
    const lock = createKeyedLock();
    let steals = 0;
    await lock.acquire("k"); // leak 1
    void lock.acquire("k"); // becomes holder after the first steal, then leaks too
    const r = await lock.acquire("k", {
      stealAfterMs: 20,
      onSteal: () => {
        steals++;
      },
    });
    expect(steals).toBe(2);
    r();
  });
});

describe("singletons", () => {
  it("exports distinct execLock and syncLock instances", async () => {
    const r = await execLock.acquire("same-key");
    const rSync = await syncLock.acquire("same-key"); // independent: no wait
    r();
    rSync();
  });
});
