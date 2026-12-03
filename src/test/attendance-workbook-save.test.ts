import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { retryWorkbookSave } from "@/lib/attendance-workbook-save";

afterEach(() => vi.useRealTimers());

it("backs off at 1/2/4 seconds then stops after four failed transport attempts", async () => {
  vi.useFakeTimers();
  const operation = vi.fn().mockRejectedValue(new TypeError("offline"));
  const waiting = vi.fn();
  const done = expect(
    retryWorkbookSave(operation, new AbortController().signal, waiting),
  ).rejects.toThrow("offline");
  await vi.advanceTimersByTimeAsync(999);
  expect(operation).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(operation).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(operation).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(4000);
  await done;
  expect(operation).toHaveBeenCalledTimes(4);
  expect(waiting.mock.calls).toEqual([[1], [2], [3]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not retry application conflicts and cancels transport retries on disposal", async () => {
  vi.useFakeTimers();
  const conflict = vi.fn().mockRejectedValue(new ApiError("stale version"));
  await expect(retryWorkbookSave(conflict, new AbortController().signal, vi.fn())).rejects.toThrow(
    "stale version",
  );
  expect(conflict).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  const offline = vi.fn().mockRejectedValue(new TypeError("offline"));
  const done = expect(retryWorkbookSave(offline, controller.signal, vi.fn())).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await done;
  await vi.runAllTimersAsync();
  expect(offline).toHaveBeenCalledTimes(1);
});

it("does not retry non-transport errors and cancels if disposal happens during the status update", async () => {
  vi.useFakeTimers();
  const applicationFailure = vi.fn().mockRejectedValue(new Error("invalid save request"));
  await expect(
    retryWorkbookSave(applicationFailure, new AbortController().signal, vi.fn()),
  ).rejects.toThrow("invalid save request");
  expect(applicationFailure).toHaveBeenCalledTimes(1);

  const controller = new AbortController();
  const offline = vi.fn().mockRejectedValue(new TypeError("offline"));
  await expect(
    retryWorkbookSave(offline, controller.signal, () => controller.abort()),
  ).rejects.toBeDefined();
  expect(offline).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("acknowledges recovery without another attempt after success", async () => {
  vi.useFakeTimers();
  const operation = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValue({ version: "saved" });
  const pending = retryWorkbookSave(operation, new AbortController().signal, vi.fn());
  await vi.runAllTimersAsync();
  expect(await pending).toEqual({ version: "saved" });
  expect(operation).toHaveBeenCalledTimes(2);
});

it("times out stalled requests and remains bounded to four total attempts", async () => {
  vi.useFakeTimers();
  const operationIds: string[] = [];
  const operation = vi.fn(() => {
    operationIds.push("same-operation-id");
    return new Promise<never>(() => {});
  });
  const waiting = vi.fn();
  const pending = expect(
    retryWorkbookSave(operation, new AbortController().signal, waiting),
  ).rejects.toThrow("timed out after 15 seconds");

  await vi.runAllTimersAsync();
  await pending;
  expect(operation).toHaveBeenCalledTimes(4);
  expect(operationIds).toEqual(Array(4).fill("same-operation-id"));
  expect(waiting.mock.calls).toEqual([[1], [2], [3]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops waiting for an in-flight request after abort", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const operation = vi.fn(() => new Promise<never>(() => {}));
  const pending = expect(retryWorkbookSave(operation, controller.signal, vi.fn())).rejects.toThrow(
    "aborted",
  );
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await pending;
  expect(operation).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
