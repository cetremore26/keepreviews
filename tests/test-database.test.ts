import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTestDatabaseUrl } from "./test-database";

afterEach(() => {
  vi.unstubAllEnvs();
});

function useTestUrl(url: string) {
  vi.stubEnv("TEST_DATABASE_URL", url);
}

describe("resolveTestDatabaseUrl", () => {
  it("rewrites localhost to 127.0.0.1", () => {
    useTestUrl("postgresql://user:pw@localhost:5433/keepreviews_test");
    expect(new URL(resolveTestDatabaseUrl()).hostname).toBe("127.0.0.1");
  });

  it("rewrites a localhost host derived from DATABASE_URL", () => {
    vi.stubEnv("TEST_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", "postgresql://user:pw@localhost:5433/keepreviews");
    const url = new URL(resolveTestDatabaseUrl());
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/keepreviews_test");
  });

  it("leaves 127.0.0.1 and [::1] as they are", () => {
    useTestUrl("postgresql://user:pw@127.0.0.1:5433/keepreviews_test");
    expect(new URL(resolveTestDatabaseUrl()).hostname).toBe("127.0.0.1");
    useTestUrl("postgresql://user:pw@[::1]:5433/keepreviews_test");
    expect(new URL(resolveTestDatabaseUrl()).hostname).toBe("[::1]");
  });

  it("keeps port, credentials and name when rewriting", () => {
    useTestUrl("postgresql://user:pw@localhost:5433/keepreviews_test");
    const url = new URL(resolveTestDatabaseUrl());
    expect(url.port).toBe("5433");
    expect(url.username).toBe("user");
    expect(url.password).toBe("pw");
    expect(url.pathname).toBe("/keepreviews_test");
  });

  it("still refuses a non-local host", () => {
    useTestUrl("postgresql://user:pw@db.example.com:5432/keepreviews_test");
    expect(() => resolveTestDatabaseUrl()).toThrow(/Refusing to run tests/);
  });

  it("still refuses a name that does not end in _test", () => {
    useTestUrl("postgresql://user:pw@localhost:5433/keepreviews");
    expect(() => resolveTestDatabaseUrl()).toThrow(/Refusing to run tests/);
  });
});
