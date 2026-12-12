import { DurableObject } from "cloudflare:workers";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const digestPattern = /^[0-9a-f]{64}$/;
const bytes = new TextEncoder();

function quota(value, fallback) {
  const limit = Number(value ?? fallback);
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 10_000) throw new Error("Invalid quota");
  return limit;
}

export class RateLimits extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (kind TEXT, ip TEXT, session TEXT, at INTEGER);
      CREATE INDEX IF NOT EXISTS events_age ON events(kind, at);
      CREATE INDEX IF NOT EXISTS events_ip ON events(kind, ip, at);
      CREATE INDEX IF NOT EXISTS events_session ON events(kind, session, at);
    `);
  }

  async check({ kind, ip, session }) {
    const now = Date.now();
    const today = Math.floor(now / day) * day;
    const rollingHour = [now - hour + 1, hour];
    const fixedDay = [today, 0];
    const hourly = quota(this.env.VARYN_CHAT_HOURLY_LIMIT, 10);
    const daily = quota(this.env.VARYN_CHAT_DAILY_LIMIT, 25);
    const windows = kind === "login"
      ? [["ownerLogin", quota(this.env.VARYN_OWNER_LOGIN_LIMIT, 5), ip, "ip", now - 15 * minute + 1, 15 * minute]]
      : [
          ["hour", hourly, ip, "ip", ...rollingHour],
          ["day", daily, ip, "ip", ...fixedDay],
          ["sessionHour", hourly, session, "session", ...rollingHour],
          ["sessionDay", daily, session, "session", ...fixedDay],
          ["global", quota(this.env.VARYN_GLOBAL_DAILY_LIMIT, 800), null, null, ...fixedDay],
        ];

    const results = this.ctx.storage.transactionSync(() => {
      const checks = windows.map(([name, limit, value, column, since, duration]) => {
        // The only possible column names come from the table of windows above.
        const predicate = column ? ` AND ${column} = ?` : "";
        const params = column ? [kind, since, value] : [kind, since];
        const { count, oldest } = this.sql.exec(
          `SELECT count(*) AS count, min(at) AS oldest FROM events WHERE kind = ? AND at >= ?${predicate}`,
          ...params,
        ).one();
        return [name, {
          limit,
          remaining: Math.max(0, limit - count),
          success: count < limit,
          reset: duration ? (oldest ?? now) + duration : today + day,
        }];
      });
      if (checks.every(([, result]) => result.success)) {
        this.sql.exec("INSERT INTO events VALUES (?, ?, ?, ?)", kind, ip, session ?? "", now);
        for (const [, result] of checks) result.remaining -= 1;
      }
      return Object.fromEntries(checks);
    });
    if (Object.values(results).every((result) => result.success)) {
      const expires = now + (kind === "login" ? 15 * minute : day);
      const nextAlarm = await this.ctx.storage.getAlarm();
      if (nextAlarm === null || expires < nextAlarm) await this.ctx.storage.setAlarm(expires);
    }
    return results;
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM events WHERE kind = 'chat' AND at <= ?", now - day);
    this.sql.exec("DELETE FROM events WHERE kind = 'login' AND at <= ?", now - 15 * minute);
    const { expires } = this.sql.exec(
      "SELECT min(at + CASE WHEN kind = 'chat' THEN ? ELSE ? END) AS expires FROM events", day, 15 * minute,
    ).one();
    if (expires !== null) await this.ctx.storage.setAlarm(expires);
  }
}

const worker = {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/check") {
      return new Response(null, { status: 404 });
    }
    const supplied = request.headers.get("Authorization") || "";
    const expected = bytes.encode(`Bearer ${env.VARYN_LIMITER_TOKEN ?? ""}`);
    const actual = bytes.encode(supplied);
    if (!env.VARYN_LIMITER_TOKEN || actual.length !== expected.length ||
        !crypto.subtle.timingSafeEqual(actual, expected)) {
      return new Response(null, { status: 401 });
    }
    const body = await request.json().catch(() => null);
    if (!body || !["chat", "login"].includes(body.kind) ||
        typeof body.ip !== "string" || !digestPattern.test(body.ip) ||
        (body.kind === "chat" && (typeof body.session !== "string" || !digestPattern.test(body.session)))) {
      return new Response(null, { status: 400 });
    }
    try {
      const { kind, ip } = body;
      const results = await env.LIMITS.getByName("varyn").check({ kind, ip, session: kind === "chat" ? body.session : null });
      return Response.json(results, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return new Response(null, { status: 503 });
    }
  },
};

export default worker;
