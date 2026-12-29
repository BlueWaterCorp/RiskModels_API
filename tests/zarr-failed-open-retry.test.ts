/** A store that failed to open is tried again after 30 seconds; it is not remembered for the 30-minute group lifetime. */
import { afterEach, expect, it, vi } from "vitest";

const download = vi.hoisted(() => vi.fn(async () => { throw Object.assign(new Error("Service Unavailable"), { code: 503 }); }));
vi.mock("@google-cloud/storage", () => ({
  Storage: class {
    bucket() {
      return { file: () => ({ download }) };
    }
  },
}));

import { _openZarrGroupForTest } from "@/lib/dal/zarr-reader";

afterEach(() => {
  vi.useRealTimers();
});

it("retries a failed open after 30 seconds, not before", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const open = () => _openZarrGroupForTest("ds_test.zarr", { bucket: "test-bucket", basePath: "test" } as never);
  const t0 = Date.now();
  expect(await open()).toBeNull();
  const reads = download.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  vi.setSystemTime(t0 + 20_000);
  await open();
  expect(download.mock.calls.length).toBe(reads);
  vi.setSystemTime(t0 + 31_000);
  await open();
  expect(download.mock.calls.length).toBeGreaterThan(reads);
});
