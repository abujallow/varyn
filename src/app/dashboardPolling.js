const REQUEST_TIMEOUT_MS = 8000;
const MAX_RETRY_MS = 15000;

export function pollDashboard(path, { interval, accept, onData, onUnavailable, onRestored }) {
  let stopped = false;
  let failures = 0;
  let nextPoll;
  let request;

  async function poll() {
    request = new AbortController();
    const timeout = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
    let data;
    try {
      const response = await fetch(path, { cache: "no-store", signal: request.signal });
      if (!response.ok) throw new Error("Dashboard endpoint unavailable");
      data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data) || data.error ||
          (accept && !accept(data))) {
        throw new Error("Invalid dashboard response");
      }
    } catch {
      if (stopped) return;
      failures += 1;
      if (failures === 1) onUnavailable?.();
      const retryMs = Math.max(2500, interval ?? 0) * 2 ** Math.min(failures - 1, 3);
      nextPoll = setTimeout(poll, Math.min(retryMs, MAX_RETRY_MS));
      return;
    } finally {
      clearTimeout(timeout);
    }

    if (stopped) return;
    onData(data);
    if (failures) onRestored?.();
    failures = 0;
    if (interval) nextPoll = setTimeout(poll, interval);
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(nextPoll);
    request?.abort();
  };
}
