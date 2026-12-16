/**
 * Issue #552: per-caller rate cap on `POST /api/ws-ticket`. The HTTP layer
 * emits `429 Too Many Requests` with a `Retry-After` header when a token
 * burns its 30/minute cap; the mobile SPA's [`mintWsTicketWithBackoff`]
 * helper retries once with a bounded wait, and surfaces a uniform toast
 * message if the retry is also 429 (issue AC: "brief back-off and surfaces
 * a non-alarming toast; does not loop"). These tests pin that contract.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mintWsTicket,
  mintWsTicketWithBackoff,
  terminalWsUrl,
  eventsWsUrl,
  isRateLimited,
  ApiError,
} from "../../src/mobile/api";

function okTicket(value = "abc123"): Response {
  return new Response(JSON.stringify({ ticket: value }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function rateLimited(retryAfter: string | null): Response {
  const headers = new Headers();
  if (retryAfter !== null) headers.set("Retry-After", retryAfter);
  return new Response(null, { status: 429, headers });
}

describe("WS ticket 429 back-off (issue #552)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isRateLimited matches ApiError with status 429", () => {
    // Mirrors `isAuthError` so callers can branch the same way.
    expect(isRateLimited(new ApiError(429, "Server is busy"))).toBe(true);
    expect(isRateLimited(new ApiError(401, "no"))).toBe(false);
    expect(isRateLimited(new ApiError(429))).toBe(true);
    expect(isRateLimited(new Error("network"))).toBe(false);
    expect(isRateLimited("string")).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });

  it("first success: no retry, no sleep", async () => {
    fetchMock.mockResolvedValueOnce(okTicket());
    const ticket = await mintWsTicketWithBackoff({
      surface: "events",
      node_id: null,
    });
    expect(ticket).toBe("abc123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("429 then 200: retries exactly once with the server's Retry-After hint", async () => {
    // First attempt is rate-limited; second succeeds. The helper should
    // wait the server-suggested delta (capped to MAX_RETRY_AFTER_MS=2000)
    // and retry exactly one more time — not loop.
    fetchMock.mockResolvedValueOnce(rateLimited("1"));
    fetchMock.mockResolvedValueOnce(okTicket("retry-ticket"));

    const sleepFn = vi.fn().mockResolvedValue(undefined);
    const ticket = await mintWsTicketWithBackoff(
      { surface: "events", node_id: null },
      { sleep: sleepFn },
    );
    expect(ticket).toBe("retry-ticket");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // One wait, and the duration was the parsed hint × 1ms (1000ms).
    expect(sleepFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).toHaveBeenCalledWith(1000);
  });

  it("429 then 429: throws ApiError(429) WITHOUT an infinite loop", async () => {
    // AC: "does not loop". The helper may NOT issue a third request when
    // the second also came back 429 — a sustained flood on a single token
    // is exactly the case where we want the client to back off HARD.
    fetchMock.mockResolvedValueOnce(rateLimited("1"));
    fetchMock.mockResolvedValueOnce(rateLimited("1"));

    const sleepFn = vi.fn().mockResolvedValue(undefined);
    let caught: unknown = null;
    try {
      await mintWsTicketWithBackoff(
        { surface: "events", node_id: null },
        { sleep: sleepFn },
      );
    } catch (e) {
      caught = e;
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepFn).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(429);
    // The message is the toast text the SPA surfaces — pin it so a UI
    // rewrite that drops the copy must update the test (intentional
    // tripwire, not noise).
    expect((caught as ApiError).message).toContain("Server is busy");
  });

  it("Retry-After header is bounded so a 60s hint doesn't freeze the UI", async () => {
    // Issue #552 AC is "brief back-off" — a 60s server hint (which is
    // what we'd see at full cap exhaustion) MUST be capped, otherwise
    // the screen freezes for the entire window. MAX_RETRY_AFTER_MS
    // is 2000 — pin that boundary.
    fetchMock.mockResolvedValueOnce(rateLimited("60"));
    fetchMock.mockResolvedValueOnce(okTicket());

    const sleepFn = vi.fn().mockResolvedValue(undefined);
    await mintWsTicketWithBackoff(
      { surface: "events", node_id: null },
      { sleep: sleepFn },
    );
    expect(sleepFn).toHaveBeenCalledWith(2000);
  });

  it("non-429 failures propagate WITHOUT a retry", async () => {
    // 401 from the mint is a different code path entirely: `isAuthError`
    // handles cookie expiry (re-auth); a 500 is a server fault. Neither
    // warrants waiting and retrying — the helper must surface them
    // immediately, NOT loop, NOT sleep.
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 500 }),
    );
    const sleepFn = vi.fn().mockResolvedValue(undefined);
    let caught: unknown = null;
    try {
      await mintWsTicketWithBackoff(
        { surface: "events", node_id: null },
        { sleep: sleepFn },
      );
    } catch (e) {
      caught = e;
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
    expect((caught as ApiError).status).toBe(500);
  });

  it('does not retry a mint cancelled during the rate-limit wait', async () => {
    fetchMock.mockResolvedValueOnce(rateLimited('1'));
    const controller = new AbortController();
    await expect(mintWsTicketWithBackoff({ surface: 'events', node_id: null }, {
      signal: controller.signal,
      sleep: async () => { controller.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("terminalWsUrl retries a 429 through the backoff helper and returns the ticket URL", async () => {
    fetchMock.mockResolvedValueOnce(rateLimited("1"));
    fetchMock.mockResolvedValueOnce(okTicket("terminal-ticket"));
    vi.useFakeTimers();
    try {
      const urlPromise = terminalWsUrl(7);
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const url = await urlPromise;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(url).toContain("/ws/terminal/7?ticket=terminal-ticket");
    } finally {
      vi.useRealTimers();
    }
  });

  it("plain mintWsTicket surfaces 429 immediately (no helper)", async () => {
    // `mintWsTicket` is the lower-level helper — it's what server-side
    // contracts and the existing #551 tests pin. It must NOT retry; the
    // backoff is opt-in via `mintWsTicketWithBackoff`. A misuse here
    // would silently degrade to no-loop semantics on a code path that
    // callers expect to fail fast.
    fetchMock.mockResolvedValueOnce(rateLimited("1"));
    await expect(
      mintWsTicket({ surface: "events", node_id: null }),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("eventsWsUrl waits the bounded Retry-After before retrying", async () => {
    fetchMock.mockResolvedValueOnce(rateLimited("2"));
    fetchMock.mockResolvedValueOnce(okTicket("events-ticket"));
    vi.useFakeTimers();
    try {
      const urlPromise = eventsWsUrl();
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const url = await urlPromise;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(url).toContain("/ws/events?ticket=events-ticket");
    } finally {
      vi.useRealTimers();
    }
  });
});
