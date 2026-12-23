import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

// Imported after mock setup (no mock needed now, but kept for compat).
const { middleware } = await import("./middleware");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable-key";
});

afterEach(() => vi.clearAllMocks());

const AUTH_COOKIE = "sb-test-auth-token=rotated-refresh-token";

describe("middleware — cookie-based auth redirects", () => {
  it("redirects a signed-in user off /login", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/login", {
        headers: { cookie: AUTH_COOKIE },
      }),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
  });

  it("redirects an unauth user to /login", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123", {
        headers: { cookie: AUTH_COOKIE },
      }),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    const res = await middleware(
      new NextRequest("https://app.test/dashboard", {
        headers: { cookie: AUTH_COOKIE },
      }),
    );

    expect(res.headers.get("location")).toBeNull();
  });
});

describe("middleware — every dashboard route requires a session", () => {
  const dashboardRoutes = readdirSync(join(__dirname, "app", "(dashboard)"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard route group", () => {
    expect(dashboardRoutes).toContain("/dashboard");
  });

  it.each(dashboardRoutes)("redirects a signed-out visitor from %s to /login", async (route) => {
    const res = await middleware(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});