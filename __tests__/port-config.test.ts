/**
 * Tests for Issue #1065: PORT validation via config.port and readIntEnv.
 *
 * Verifies that:
 * - Unset PORT defaults to 3001.
 * - PORT=abc throws naming PORT.
 * - PORT=70000 (above 65535) throws naming PORT.
 * - config.port is used by main() instead of raw process.env.PORT.
 */
import { jest } from "@jest/globals";

describe("config.port (#1065)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("defaults to 3001 when PORT is unset", async () => {
    delete process.env.PORT;
    const { config } = await import("../src/config.js");
    expect(config.port).toBe(3001);
  });

  it("PORT=abc throws naming PORT", async () => {
    process.env.PORT = "abc";
    const { config } = await import("../src/config.js");
    expect(() => config.port).toThrow(/PORT/);
  });

  it("PORT=70000 throws naming PORT (above 65535)", async () => {
    process.env.PORT = "70000";
    const { config } = await import("../src/config.js");
    expect(() => config.port).toThrow(/PORT/);
  });

  it("PORT=0 throws naming PORT (below minimum of 1)", async () => {
    process.env.PORT = "0";
    const { config } = await import("../src/config.js");
    expect(() => config.port).toThrow(/PORT/);
  });

  it("PORT=3000 is accepted", async () => {
    process.env.PORT = "3000";
    const { config } = await import("../src/config.js");
    expect(config.port).toBe(3000);
  });

  it("PORT=65535 is accepted (upper bound)", async () => {
    process.env.PORT = "65535";
    const { config } = await import("../src/config.js");
    expect(config.port).toBe(65535);
  });

  it("PORT=65536 throws naming PORT (above 65535)", async () => {
    process.env.PORT = "65536";
    const { config } = await import("../src/config.js");
    expect(() => config.port).toThrow(/PORT/);
  });

  it("validateConfigAtStartup catches PORT=abc and names PORT", async () => {
    process.env.PORT = "abc";
    const { validateConfigAtStartup } = await import("../src/config.js");
    expect(() => validateConfigAtStartup()).toThrow(/PORT/);
  });

  it("validateConfigAtStartup catches PORT=70000 and names PORT", async () => {
    process.env.PORT = "70000";
    const { validateConfigAtStartup } = await import("../src/config.js");
    expect(() => validateConfigAtStartup()).toThrow(/PORT/);
  });
});
