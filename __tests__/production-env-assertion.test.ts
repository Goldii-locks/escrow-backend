import { jest } from "@jest/globals";

/**
 * Covers the production startup assertion in src/index.ts.
 *
 * This imports the real entry point rather than re-implementing the check,
 * so deleting the assertion — or moving it below a side effect — fails here.
 * ES module imports are evaluated before the module body, so the throw
 * happens after dotenv/config has loaded but before runMigrations(), startPoller()
 * and app.listen(); nothing binds a port and no database is touched.
 */
describe("production startup assertion (src/index.ts)", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("throws and names every missing variable when NODE_ENV=production", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.API_KEY;
    delete process.env.ADMIN_API_KEY;
    delete process.env.ALLOWED_ORIGINS;
    delete process.env.CONTRACT_ID;

    // dotenv/config may repopulate some of these from a local .env, so
    // assert on the ones the repo's .env.example does not provide.
    await expect(import("../src/index.js")).rejects.toThrow(
      /Missing required production environment variables:.*API_KEY/,
    );
  });

  it("names ADMIN_API_KEY specifically when only that one is absent", async () => {
    process.env.NODE_ENV = "production";
    process.env.API_KEY = "set";
    process.env.ALLOWED_ORIGINS = "https://example.test";
    process.env.CONTRACT_ID = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
    delete process.env.ADMIN_API_KEY;

    await expect(import("../src/index.js")).rejects.toThrow(
      "Missing required production environment variables: ADMIN_API_KEY",
    );
  });

  describe("EMAIL_PUBLIC_BASE_URL with SMTP_URL", () => {
    const setRequiredProductionEnv = () => {
      process.env.NODE_ENV = "production";
      process.env.API_KEY = "set";
      process.env.ADMIN_API_KEY = "set";
      process.env.ALLOWED_ORIGINS = "https://example.test";
      process.env.CONTRACT_ID = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
      process.env.SOROBAN_RPC_URL = "https://rpc.example.test";
      process.env.SOROBAN_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
    };

    it("fails startup naming EMAIL_PUBLIC_BASE_URL when SMTP_URL is set but the base URL is absent", async () => {
      setRequiredProductionEnv();
      process.env.SMTP_URL = "smtp://user:pass@smtp.example.test:587";
      delete process.env.EMAIL_PUBLIC_BASE_URL;

      await expect(import("../src/index.js")).rejects.toThrow(
        /EMAIL_PUBLIC_BASE_URL/,
      );
    });

    it("is unaffected when SMTP_URL is unset", async () => {
      setRequiredProductionEnv();
      delete process.env.SMTP_URL;
      delete process.env.EMAIL_PUBLIC_BASE_URL;

      // Startup must not fail on EMAIL_PUBLIC_BASE_URL; any other failure
      // (e.g. a missing unrelated variable from a local .env) is acceptable.
      let error: unknown;
      try {
        await import("../src/index.js");
      } catch (err) {
        error = err;
      }
      if (error instanceof Error) {
        expect(error.message).not.toMatch(/EMAIL_PUBLIC_BASE_URL/);
      }
    });

    it("rejects a non-https EMAIL_PUBLIC_BASE_URL", async () => {
      setRequiredProductionEnv();
      process.env.SMTP_URL = "smtp://user:pass@smtp.example.test:587";
      process.env.EMAIL_PUBLIC_BASE_URL = "http://mail.example.test";

      await expect(import("../src/index.js")).rejects.toThrow(
        /EMAIL_PUBLIC_BASE_URL/,
      );
    });

    it("rejects a localhost EMAIL_PUBLIC_BASE_URL", async () => {
      setRequiredProductionEnv();
      process.env.SMTP_URL = "smtp://user:pass@smtp.example.test:587";
      process.env.EMAIL_PUBLIC_BASE_URL = "https://localhost:3000";

      await expect(import("../src/index.js")).rejects.toThrow(
        /EMAIL_PUBLIC_BASE_URL/,
      );
    });
  });
});
