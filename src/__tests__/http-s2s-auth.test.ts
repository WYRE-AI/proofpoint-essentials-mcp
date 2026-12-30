/**
 * HTTP transport fail-closed auth (CWE-306).
 *
 * Startup requires a real CONDUIT_S2S_SECRET. Known placeholders are refused
 * even when MCP_ALLOW_INSECURE_DEV=1. That flag listens on 127.0.0.1 only.
 * A configured secret honors MCP_HTTP_HOST. Gateway mode rejects /mcp
 * requests that omit X-Proofpoint-Essentials-* credential headers and must
 * not fall back to PROOFPOINT_ESSENTIALS_* in process.env.
 */

import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const clientCtor = vi.hoisted(() => vi.fn());

vi.mock("@wyre-ai/node-proofpoint-essentials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wyre-ai/node-proofpoint-essentials")>();

  class ProofpointEssentialsClient {
    readonly orgs: { get: (domain: string) => Promise<{ id: number; primary_domain: string; via: string }> };

    constructor(credentials: unknown) {
      clientCtor(credentials);
      this.orgs = {
        get: async (domain: string) => ({ id: 1, primary_domain: domain, via: "stub-client" }),
      };
    }
  }

  return { ...actual, ProofpointEssentialsClient };
});

import { startHttpTransport } from "../index.js";

const S2S_SECRET = "s2s-do-not-log-7f3a";
const MIXED_CASE_SECRET = "AbC-not-placeholder";
const ENV_USERNAME = "env-user-must-not-be-used";
const ENV_PASSWORD = "env-password-must-not-be-used";
const ENV_REGION = "eu1";

const ENV_KEYS = [
  "CONDUIT_S2S_SECRET",
  "CORS_ALLOWED_ORIGINS",
  "MCP_ALLOW_INSECURE_DEV",
  "MCP_HTTP_PORT",
  "MCP_HTTP_HOST",
  "AUTH_MODE",
  "PROOFPOINT_ESSENTIALS_USERNAME",
  "PROOFPOINT_ESSENTIALS_PASSWORD",
  "PROOFPOINT_ESSENTIALS_REGION",
  "LOG_LEVEL",
  "MCP_TRANSPORT",
] as const;

const savedEnv = new Map<string, string | undefined>();
const servers: Server[] = [];

function mintS2sHeader(secret: string, unixSeconds = Math.floor(Date.now() / 1000)): string {
  const message = `t=${unixSeconds}`;
  const hex = createHmac("sha256", secret).update(message).digest("hex");
  return `${message},v1=${hex}`;
}

function captureStderr(): { text: () => string; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  return {
    text: () => lines.join(""),
    restore: () => spy.mockRestore(),
  };
}

function exitSpy() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${String(code)}`);
  }) as typeof process.exit);
}

interface HttpResult {
  headers: Headers;
  status: number;
  body: string;
}

function sendHttp(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return fetch(`http://127.0.0.1:${options.port}${options.path}`, {
    method: options.method ?? "GET",
    headers: options.headers,
    body: options.body,
  }).then(async (response) => ({
    headers: response.headers,
    status: response.status,
    body: await response.text(),
  }));
}

async function listen(): Promise<{ port: number; address: string; server: Server }> {
  const server = await startHttpTransport();
  servers.push(server);
  const bound = server.address() as AddressInfo | null;
  if (!bound || typeof bound === "string") {
    throw new Error("HTTP server did not bind a TCP port");
  }
  return { port: bound.port, address: bound.address, server };
}

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

const listTools = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
});

const orgGet = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: {
    name: "proofpoint_essentials_org_get",
    arguments: { domain: "header.example" },
  },
});

const gatewayCredentialHeaders = {
  "x-proofpoint-essentials-username": "header-user",
  "x-proofpoint-essentials-password": "header-password",
  "x-proofpoint-essentials-region": "eu1",
};

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(S2S_SECRET);
  expect(text).not.toContain(MIXED_CASE_SECRET);
  expect(text).not.toContain(ENV_USERNAME);
  expect(text).not.toContain(ENV_PASSWORD);
  expect(text).not.toContain("header-password");
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server) continue;
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
});

beforeEach(() => {
  process.env.MCP_HTTP_PORT = "0";
  process.env.MCP_HTTP_HOST = "127.0.0.1";
  process.env.LOG_LEVEL = "info";
  delete process.env.CONDUIT_S2S_SECRET;
  delete process.env.CORS_ALLOWED_ORIGINS;
  delete process.env.MCP_ALLOW_INSECURE_DEV;
  delete process.env.AUTH_MODE;
  delete process.env.PROOFPOINT_ESSENTIALS_USERNAME;
  delete process.env.PROOFPOINT_ESSENTIALS_PASSWORD;
  delete process.env.PROOFPOINT_ESSENTIALS_REGION;
  clientCtor.mockClear();
});

describe("HTTP startup", () => {
  it("refuses to start when CONDUIT_S2S_SECRET is empty", async () => {
    const logs = captureStderr();
    const exit = exitSpy();

    try {
      await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      const text = logs.text();
      expect(text).toContain("Refusing to start HTTP transport");
      expect(text).toContain("CONDUIT_S2S_SECRET is empty");
      expect(text).toContain("MCP_ALLOW_INSECURE_DEV=1");
      assertNoSecrets(text);
    } finally {
      exit.mockRestore();
      logs.restore();
    }
  });

  it("refuses a whitespace-only secret", async () => {
    process.env.CONDUIT_S2S_SECRET = "   ";
    const logs = captureStderr();
    const exit = exitSpy();

    try {
      await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
      expect(logs.text()).toContain("CONDUIT_S2S_SECRET is empty");
    } finally {
      exit.mockRestore();
      logs.restore();
    }
  });

  it.each(["true", "0", "yes"])("still refuses when MCP_ALLOW_INSECURE_DEV is %s", async (flag) => {
    process.env.MCP_ALLOW_INSECURE_DEV = flag;
    const logs = captureStderr();
    const exit = exitSpy();

    try {
      await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
      expect(logs.text()).toContain("Refusing to start HTTP transport");
    } finally {
      exit.mockRestore();
      logs.restore();
    }
  });

  it.each(["changeme", "ChangeMe", "  your-s2s-secret  ", "replace-with-a-real-secret", "PLACEHOLDER"])(
    "refuses known placeholder %j and does not log it",
    async (placeholder) => {
      process.env.CONDUIT_S2S_SECRET = placeholder;
      const logs = captureStderr();
      const exit = exitSpy();

      try {
        await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
        expect(exit).toHaveBeenCalledWith(1);
        const text = logs.text();
        expect(text).toContain("known placeholder");
        expect(text).toContain("openssl rand -hex 32");
        expect(text).not.toContain(placeholder.trim());
        assertNoSecrets(text);
      } finally {
        exit.mockRestore();
        logs.restore();
      }
    }
  );

  it("refuses a placeholder even when MCP_ALLOW_INSECURE_DEV=1", async () => {
    process.env.CONDUIT_S2S_SECRET = "Secret";
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    const logs = captureStderr();
    const exit = exitSpy();

    try {
      await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
      const text = logs.text();
      expect(text).toContain("known placeholder");
      expect(text).not.toContain("SECURITY WARNING");
      expect(text).not.toMatch(/\bSecret\b/);
    } finally {
      exit.mockRestore();
      logs.restore();
    }
  });

  it("allows startup with a warning when MCP_ALLOW_INSECURE_DEV=1 and binds 127.0.0.1", async () => {
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    delete process.env.MCP_HTTP_HOST;
    process.env.LOG_LEVEL = "error";
    const logs = captureStderr();

    try {
      const server = await listen();
      expect(server.address).toBe("127.0.0.1");
      const text = logs.text();
      expect(text).toContain("SECURITY WARNING");
      expect(text).toContain("CONDUIT_S2S_SECRET is empty");
      expect(text).toContain("MCP_ALLOW_INSECURE_DEV=1");
      expect(text).toContain("127.0.0.1 only");
      expect(text).not.toContain("not a loopback address");
      assertNoSecrets(text);
    } finally {
      logs.restore();
    }
  });

  it("forces 127.0.0.1 when the dev bypass is set and MCP_HTTP_HOST is not loopback", async () => {
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    process.env.MCP_HTTP_HOST = "0.0.0.0";
    const logs = captureStderr();

    try {
      const server = await listen();
      expect(server.address).toBe("127.0.0.1");
      const text = logs.text();
      expect(text).toContain("MCP_HTTP_HOST=0.0.0.0 is not a loopback address");
      expect(text).toContain("Binding 127.0.0.1 only");
      expect(text).toContain("listening on http://127.0.0.1:");
      assertNoSecrets(text);
    } finally {
      logs.restore();
    }
  });

  it("forces 127.0.0.1 when the dev bypass is set and MCP_HTTP_HOST is localhost", async () => {
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    process.env.MCP_HTTP_HOST = "localhost";
    const logs = captureStderr();

    try {
      const server = await listen();
      expect(server.address).toBe("127.0.0.1");
      expect(logs.text()).toContain("SECURITY WARNING");
      expect(logs.text()).not.toContain("not a loopback address");
      expect(logs.text()).toContain("listening on http://127.0.0.1:");
    } finally {
      logs.restore();
    }
  });

  it("honors a non-loopback MCP_HTTP_HOST when CONDUIT_S2S_SECRET is set", async () => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.MCP_HTTP_HOST = "0.0.0.0";
    const logs = captureStderr();

    try {
      const server = await listen();
      expect(server.address).toBe("0.0.0.0");
      const text = logs.text();
      expect(text).toContain("listening on http://0.0.0.0:");
      expect(text).not.toContain("not a loopback address");
      assertNoSecrets(text);
    } finally {
      logs.restore();
    }
  });

  it("binds 127.0.0.1 when MCP_HTTP_HOST is unset and a secret is set", async () => {
    delete process.env.MCP_HTTP_HOST;
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    const logs = captureStderr();

    try {
      const server = await listen();
      expect(server.address).toBe("127.0.0.1");
      assertNoSecrets(logs.text());
    } finally {
      logs.restore();
    }
  });

  it("accepts a secret that merely contains a placeholder word", async () => {
    process.env.CONDUIT_S2S_SECRET = "hex-secret-value-not-placeholder";
    const exit = exitSpy();

    try {
      const server = await listen();
      expect(server.address).toBe("127.0.0.1");
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });
});

describe("HTTP CORS", () => {
  const claude = "https://claude.ai";
  const allowlist = "https://claude.ai, https://example.com";

  beforeEach(() => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = "gateway";
  });

  it.each([
    [undefined, claude, null],
    ["   ", claude, null],
    [allowlist, undefined, null],
    [allowlist, claude, claude],
    [allowlist, "https://example.com", "https://example.com"],
    [allowlist, "https://evil.example", null],
    [allowlist, "https://Claude.ai", null],
    ["*", "*", null],
  ] as const)("checks allowlist %s against Origin %s on /health", async (config, origin, expected) => {
    if (config !== undefined) process.env.CORS_ALLOWED_ORIGINS = config;
    const { port } = await listen();
    const response = await sendHttp({ port, path: "/health", headers: origin ? { origin } : {} });

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(expected);
    const vary = response.headers.get("Vary")?.toLowerCase().split(",").map((name) => name.trim());
    expect(vary?.filter((name) => name === "origin") ?? []).toEqual(config?.trim() ? ["origin"] : []);
  });

  it("applies the allowlist to preflight, rejected and signed MCP requests", async () => {
    process.env.CORS_ALLOWED_ORIGINS = allowlist;
    const { port } = await listen();
    const request = { port, path: "/mcp", headers: { origin: claude } };
    const preflight = await sendHttp({ ...request, method: "OPTIONS" });
    const rejected = await sendHttp(request);
    const signed = await sendHttp({
      ...request,
      method: "POST",
      headers: mcpHeaders({
        origin: claude,
        ...gatewayCredentialHeaders,
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
      }),
      body: listTools,
    });

    expect(preflight.status).toBe(204);
    expect(rejected.status).toBe(401);
    expect(signed.status).toBe(200);
    for (const response of [preflight, rejected, signed]) {
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(claude);
      expect(response.headers.get("Vary")).toContain("Origin");
    }
  });
});

describe("HTTP /mcp authentication", () => {
  beforeEach(() => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = "gateway";
    process.env.PROOFPOINT_ESSENTIALS_USERNAME = ENV_USERNAME;
    process.env.PROOFPOINT_ESSENTIALS_PASSWORD = ENV_PASSWORD;
    process.env.PROOFPOINT_ESSENTIALS_REGION = ENV_REGION;
  });

  it("returns 401 when the S2S header is missing or invalid and does not read credentials", async () => {
    const logs = captureStderr();
    const server = await listen();

    try {
      const missing = await sendHttp({
        port: server.port,
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders(gatewayCredentialHeaders),
        body: listTools,
      });
      const invalid = await sendHttp({
        port: server.port,
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders({
          ...gatewayCredentialHeaders,
          "x-gateway-s2s": mintS2sHeader("wrong-secret"),
        }),
        body: listTools,
      });

      expect(missing.status).toBe(401);
      expect(invalid.status).toBe(401);
      expect(missing.body).toContain("X-Gateway-S2S");
      expect(invalid.body).toContain("X-Gateway-S2S");
      assertNoSecrets(missing.body);
      assertNoSecrets(invalid.body);
      assertNoSecrets(logs.text());
      expect(clientCtor).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  it("returns 401 in gateway mode without credential headers and does not use env credentials", async () => {
    const server = await listen();

    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: listTools,
    });

    expect(response.status).toBe(401);
    expect(response.body).toContain("Missing credentials");
    expect(response.body).toContain("X-Proofpoint-Essentials-Username");
    expect(response.body).toContain("X-Proofpoint-Essentials-Password");
    const payload = JSON.parse(response.body) as { error?: { code?: number } };
    expect(payload.error?.code).toBe(-32001);
    assertNoSecrets(response.body);
    expect(response.body).not.toContain(ENV_REGION);
    expect(clientCtor).not.toHaveBeenCalled();
  });

  it("returns 401 when any one gateway credential header is missing or blank", async () => {
    const server = await listen();
    const s2s = mintS2sHeader(S2S_SECRET);

    const partial = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": s2s,
        "x-proofpoint-essentials-username": gatewayCredentialHeaders["x-proofpoint-essentials-username"],
      }),
      body: listTools,
    });
    const blank = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": s2s,
        ...gatewayCredentialHeaders,
        "x-proofpoint-essentials-password": "   ",
      }),
      body: listTools,
    });

    expect(partial.status).toBe(401);
    expect(blank.status).toBe(401);
    expect(partial.body).toContain("X-Proofpoint-Essentials-Password");
    assertNoSecrets(partial.body);
    assertNoSecrets(blank.body);
    expect(clientCtor).not.toHaveBeenCalled();
  });

  it("accepts a valid S2S header plus credential headers and uses those credentials", async () => {
    const logs = captureStderr();
    const server = await listen();

    try {
      const listed = await sendHttp({
        port: server.port,
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders({
          "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
          ...gatewayCredentialHeaders,
        }),
        body: listTools,
      });
      const called = await sendHttp({
        port: server.port,
        method: "POST",
        path: "/mcp",
        headers: mcpHeaders({
          "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
          ...gatewayCredentialHeaders,
        }),
        body: orgGet,
      });

      expect(listed.status).toBe(200);
      expect(listed.body).toContain("proofpoint_essentials_org_get");
      expect(called.status).toBe(200);
      expect(called.body).toContain("stub-client");
      expect(called.body).toContain("header.example");
      assertNoSecrets(listed.body);
      assertNoSecrets(called.body);
      assertNoSecrets(logs.text());
      expect(clientCtor).toHaveBeenCalledWith({
        username: "header-user",
        password: "header-password",
        region: "eu1",
      });
      expect(clientCtor).not.toHaveBeenCalledWith(
        expect.objectContaining({ username: ENV_USERNAME, password: ENV_PASSWORD })
      );
    } finally {
      logs.restore();
    }
  });

  it("verifies the HMAC with the original secret, not a lower-cased copy", async () => {
    process.env.CONDUIT_S2S_SECRET = MIXED_CASE_SECRET;
    const server = await listen();

    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(MIXED_CASE_SECRET),
        ...gatewayCredentialHeaders,
      }),
      body: listTools,
    });

    expect(response.status).toBe(200);
    expect(response.body).not.toContain(MIXED_CASE_SECRET);

    const lower = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(MIXED_CASE_SECRET.toLowerCase()),
        ...gatewayCredentialHeaders,
      }),
      body: listTools,
    });
    expect(lower.status).toBe(401);
  });

  it("serves /health without authentication and without reading credentials", async () => {
    const server = await listen();

    const response = await sendHttp({ port: server.port, path: "/health" });

    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { status?: string; authMode?: string; credentials?: unknown };
    expect(body.status).toBe("ok");
    expect(body.authMode).toBe("gateway");
    expect(body.credentials).toBeUndefined();
    assertNoSecrets(response.body);
    expect(clientCtor).not.toHaveBeenCalled();

    const healthz = await sendHttp({ port: server.port, path: "/healthz" });
    expect(healthz.status).toBe(200);
    expect(clientCtor).not.toHaveBeenCalled();
  });

  it("skips X-Gateway-S2S when the insecure-dev bypass is on and still requires gateway credentials", async () => {
    delete process.env.CONDUIT_S2S_SECRET;
    process.env.MCP_ALLOW_INSECURE_DEV = "1";
    const server = await listen();

    const open = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders(),
      body: listTools,
    });
    expect(open.status).toBe(401);
    expect(open.body).toContain("X-Proofpoint-Essentials-Username");
    expect(open.body).not.toContain("X-Gateway-S2S");

    const withCreds = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders(gatewayCredentialHeaders),
      body: listTools,
    });
    expect(withCreds.status).toBe(200);
    expect(withCreds.body).toContain("proofpoint_essentials_org_get");
    expect(clientCtor).not.toHaveBeenCalled();
  });
});

describe("HTTP env mode", () => {
  it("serves /mcp with a valid S2S header and uses env credentials, not a missing header", async () => {
    process.env.CONDUIT_S2S_SECRET = S2S_SECRET;
    process.env.AUTH_MODE = "env";
    process.env.PROOFPOINT_ESSENTIALS_USERNAME = ENV_USERNAME;
    process.env.PROOFPOINT_ESSENTIALS_PASSWORD = ENV_PASSWORD;
    process.env.PROOFPOINT_ESSENTIALS_REGION = ENV_REGION;
    const server = await listen();

    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: orgGet,
    });

    expect(response.status).toBe(200);
    expect(response.body).toContain("stub-client");
    assertNoSecrets(response.body);
    expect(clientCtor).toHaveBeenCalledWith({
      username: ENV_USERNAME,
      password: ENV_PASSWORD,
      region: ENV_REGION,
    });
  });
});
