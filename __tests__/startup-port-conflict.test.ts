/**
 * Tests for Issue #1071: start listen() before poller & reconciliation, and
 * handle port conflicts cleanly.
 *
 * Verifies that:
 * - When a port conflict (EADDRINUSE) occurs, neither the poller nor the
 *   reconciler starts, a clear log line is emitted, and the process exits 1.
 * - On normal startup, listen() is called before startPoller() and
 *   startReconciliationJob().
 */
import { jest } from "@jest/globals";
import express from "express";
import type { Server } from "http";
import { main } from "../src/index.js";

type ErrorHandler = (err: NodeJS.ErrnoException) => void;

/** Build a minimal EADDRINUSE error. */
function eaddrinuse(port: number): NodeJS.ErrnoException {
  const err = new Error(`listen EADDRINUSE :::${port}`) as NodeJS.ErrnoException;
  err.code = "EADDRINUSE";
  return err;
}

describe("port conflict handling (#1071)", () => {
  it("exits 1 and starts neither poller nor reconciler on EADDRINUSE", async () => {
    // Capture the "error" handler registered via server.once() so we can fire
    // it after main() has set up all its hooks.
    let errorCb: ErrorHandler | undefined;
    // A promise that resolves as soon as main() calls listen(), at which point
    // server.once("error", cb) has already been registered.
    let listenResolve!: () => void;
    const listenCalledP = new Promise<void>((res) => {
      listenResolve = res;
    });

    const server = {
      close: jest.fn(),
      once: jest.fn((event: string, cb: ErrorHandler) => {
        if (event === "error") errorCb = cb;
      }),
    } as unknown as Server;

    const startPoller = jest.fn();
    const startReconciliationJob = jest.fn();
    const exit = jest.fn();
    const logError = jest.fn();

    const { default: logger } = await import("../src/utils/logger.js");
    const logSpy = jest.spyOn(logger, "error").mockImplementation((...args) => {
      logError(...args);
      return logger;
    });

    const listen = jest.fn(
      (_app: express.Express, _port: string | number, _onListening?: () => void) => {
        // Signal that listen() was reached; do NOT call _onListening so the
        // server appears stuck waiting for a port that is in use.
        listenResolve();
        return server;
      },
    );

    const pending = main({
      createApp: () => express(),
      runMigrations: jest.fn(),
      markIndexerStarted: jest.fn(),
      assertRpcNetworkMatches: jest.fn(async () => {}),
      startPoller,
      startReconciliationJob,
      registerShutdownHandlers: jest.fn(),
      listen,
      exit,
      port: 3001,
    });

    // Wait until main() has reached listen() so server.once("error", cb) is
    // already registered before we fire the event.
    await listenCalledP;
    expect(errorCb).toBeDefined();

    // Simulate the OS rejecting the port.
    errorCb!(eaddrinuse(3001));

    await pending;

    expect(exit).toHaveBeenCalledWith(1);
    expect(startPoller).not.toHaveBeenCalled();
    expect(startReconciliationJob).not.toHaveBeenCalled();

    // A clear log line naming the failure must have been emitted.
    expect(logError).toHaveBeenCalledWith(
      expect.stringMatching(/HTTP server failed to start/i),
      expect.objectContaining({ code: "EADDRINUSE" }),
    );

    logSpy.mockRestore();
  });
});

describe("normal startup ordering (#1071)", () => {
  it("calls listen() before startPoller() and startReconciliationJob()", async () => {
    const order: string[] = [];
    const server = {
      close: jest.fn(),
      once: jest.fn(),
    } as unknown as Server;

    const listen = jest.fn(
      (_app: express.Express, _port: string | number, onListening?: () => void) => {
        order.push("listen");
        // Invoke the callback synchronously to simulate a successful bind.
        onListening?.();
        return server;
      },
    );

    await main({
      createApp: () => express(),
      runMigrations: jest.fn(),
      markIndexerStarted: jest.fn(),
      assertRpcNetworkMatches: jest.fn(async () => {}),
      startPoller: jest.fn(() => { order.push("poller"); }),
      startReconciliationJob: jest.fn(() => { order.push("reconciliation"); }),
      registerShutdownHandlers: jest.fn(),
      listen,
      exit: jest.fn(),
      port: 3001,
    });

    const listenIdx = order.indexOf("listen");
    const pollerIdx = order.indexOf("poller");
    const reconcileIdx = order.indexOf("reconciliation");

    expect(listenIdx).toBeGreaterThanOrEqual(0);
    // Both poller and reconciler must start after listen.
    expect(pollerIdx).toBeGreaterThan(listenIdx);
    expect(reconcileIdx).toBeGreaterThan(listenIdx);
  });
});
