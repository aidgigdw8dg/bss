import type { Client } from "@buape/carbon";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../../runtime.js";

const {
  attachDiscordGatewayLoggingMock,
  getDiscordGatewayEmitterMock,
  registerGatewayMock,
  stopGatewayLoggingMock,
  unregisterGatewayMock,
  waitForDiscordGatewayStopMock,
} = vi.hoisted(() => {
  const stopGatewayLoggingMock = vi.fn();
  return {
    attachDiscordGatewayLoggingMock: vi.fn(() => stopGatewayLoggingMock),
    getDiscordGatewayEmitterMock: vi.fn(() => undefined),
    waitForDiscordGatewayStopMock: vi.fn(() => Promise.resolve()),
    registerGatewayMock: vi.fn(),
    unregisterGatewayMock: vi.fn(),
    stopGatewayLoggingMock,
  };
});

vi.mock("../gateway-logging.js", () => ({
  attachDiscordGatewayLogging: attachDiscordGatewayLoggingMock,
}));

vi.mock("../monitor.gateway.js", () => ({
  getDiscordGatewayEmitter: getDiscordGatewayEmitterMock,
  waitForDiscordGatewayStop: waitForDiscordGatewayStopMock,
}));

vi.mock("./gateway-registry.js", () => ({
  registerGateway: registerGatewayMock,
  unregisterGateway: unregisterGatewayMock,
}));

describe("runDiscordGatewayLifecycle", () => {
  beforeEach(() => {
    attachDiscordGatewayLoggingMock.mockClear();
    getDiscordGatewayEmitterMock.mockClear();
    waitForDiscordGatewayStopMock.mockClear();
    registerGatewayMock.mockClear();
    unregisterGatewayMock.mockClear();
    stopGatewayLoggingMock.mockClear();
  });

  const createLifecycleHarness = (params?: {
    accountId?: string;
    start?: () => Promise<void>;
    stop?: () => Promise<void>;
  }) => {
    const start = vi.fn(params?.start ?? (async () => undefined));
    const stop = vi.fn(params?.stop ?? (async () => undefined));
    const threadStop = vi.fn();
    return {
      start,
      stop,
      threadStop,
      lifecycleParams: {
        accountId: params?.accountId ?? "default",
        client: { getPlugin: vi.fn(() => undefined) } as unknown as Client,
        runtime: {} as RuntimeEnv,
        isDisallowedIntentsError: () => false,
        voiceManager: null,
        voiceManagerRef: { current: null },
        execApprovalsHandler: { start, stop },
        threadBindings: { stop: threadStop },
      },
    };
  };

  function expectLifecycleCleanup(params: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    threadStop: ReturnType<typeof vi.fn>;
    waitCalls: number;
  }) {
    expect(params.start).toHaveBeenCalledTimes(1);
    expect(params.stop).toHaveBeenCalledTimes(1);
    expect(waitForDiscordGatewayStopMock).toHaveBeenCalledTimes(params.waitCalls);
    expect(unregisterGatewayMock).toHaveBeenCalledWith("default");
    expect(stopGatewayLoggingMock).toHaveBeenCalledTimes(1);
    expect(params.threadStop).toHaveBeenCalledTimes(1);
  }

  it("cleans up thread bindings when exec approvals startup fails", async () => {
    const { runDiscordGatewayLifecycle } = await import("./provider.lifecycle.js");
    const { lifecycleParams, start, stop, threadStop } = createLifecycleHarness({
      start: async () => {
        throw new Error("startup failed");
      },
    });

    await expect(runDiscordGatewayLifecycle(lifecycleParams)).rejects.toThrow("startup failed");

    expectLifecycleCleanup({ start, stop, threadStop, waitCalls: 0 });
  });

  it("cleans up when gateway wait fails after startup", async () => {
    const { runDiscordGatewayLifecycle } = await import("./provider.lifecycle.js");
    waitForDiscordGatewayStopMock.mockRejectedValueOnce(new Error("gateway wait failed"));
    const { lifecycleParams, start, stop, threadStop } = createLifecycleHarness();

    await expect(runDiscordGatewayLifecycle(lifecycleParams)).rejects.toThrow(
      "gateway wait failed",
    );

    expectLifecycleCleanup({ start, stop, threadStop, waitCalls: 1 });
  });

  it("cleans up after successful gateway wait", async () => {
    const { runDiscordGatewayLifecycle } = await import("./provider.lifecycle.js");
    const { lifecycleParams, start, stop, threadStop } = createLifecycleHarness();

    await expect(runDiscordGatewayLifecycle(lifecycleParams)).resolves.toBeUndefined();

    expectLifecycleCleanup({ start, stop, threadStop, waitCalls: 1 });
  });

  it("health watchdog forces reconnect when disconnected beyond threshold", async () => {
    vi.useFakeTimers();
    const { EventEmitter } = await import("node:events");
    const emitter = new EventEmitter();
    const gateway = {
      isConnected: true,
      options: { reconnect: {} },
      disconnect: vi.fn(),
      connect: vi.fn(),
    };
    getDiscordGatewayEmitterMock.mockReturnValueOnce(emitter as never);

    let resolveWait!: () => void;
    waitForDiscordGatewayStopMock.mockReturnValueOnce(
      new Promise<void>((r) => {
        resolveWait = r;
      }),
    );

    const { runDiscordGatewayLifecycle } = await import("./provider.lifecycle.js");
    const logFn = vi.fn();
    const lifecycleParams = {
      accountId: "test",
      client: { getPlugin: vi.fn(() => gateway) } as unknown as Client,
      runtime: { log: logFn } as unknown as RuntimeEnv,
      isDisallowedIntentsError: () => false,
      voiceManager: null,
      voiceManagerRef: { current: null },
      execApprovalsHandler: { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
      threadBindings: { stop: vi.fn() },
    };

    const promise = runDiscordGatewayLifecycle(lifecycleParams);

    // Simulate: gateway connected for a while, then disconnects
    vi.advanceTimersByTime(60_000);
    expect(gateway.disconnect).not.toHaveBeenCalled();

    // Gateway drops
    gateway.isConnected = false;

    // First check: only 60s disconnected, below 90s threshold
    vi.advanceTimersByTime(60_000);
    expect(gateway.disconnect).not.toHaveBeenCalled();

    // Second check: now 120s disconnected, above 90s threshold
    vi.advanceTimersByTime(60_000);
    expect(gateway.disconnect).toHaveBeenCalledTimes(1);
    expect(gateway.connect).toHaveBeenCalledWith(false);
    expect(logFn).toHaveBeenCalledWith(expect.stringContaining("discord health watchdog"));

    resolveWait();
    await promise;
    vi.useRealTimers();
  });
});
