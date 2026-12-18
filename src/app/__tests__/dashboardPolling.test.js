import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollDashboard } from "../dashboardPolling.js";

describe("dashboard read retries", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("backs off on cold start, reports recovery once, and resumes the normal cadence", async () => {
    const ready = { enabled: true };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValue({ ok: true, json: async () => ready });
    vi.stubGlobal("fetch", fetch);
    const onData = vi.fn();
    const onUnavailable = vi.fn();
    const onRestored = vi.fn();
    const stop = pollDashboard("/api/varyn/heartbeat", { interval: 5000, onData, onUnavailable, onRestored });
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10000);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledWith(ready);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(4);
    stop();
    await vi.advanceTimersByTimeAsync(15000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("retries an invalid config payload and stops after valid config arrives", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ runtime: {} }) });
    vi.stubGlobal("fetch", fetch);
    const onData = vi.fn();
    const stop = pollDashboard("/api/varyn/config", { accept: (data) => Boolean(data.runtime), onData });
    await vi.advanceTimersByTimeAsync(30000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onData).toHaveBeenCalledExactlyOnceWith({ runtime: {} });
    stop();
  });

  it("keeps one request in flight and aborts on timeout and disposal", async () => {
    const fetch = vi.fn((_path, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const onUnavailable = vi.fn();
    const stop = pollDashboard("/api/varyn/telemetry", { interval: 1500, onUnavailable });
    await vi.advanceTimersByTimeAsync(7999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2501);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    stop();
    expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
