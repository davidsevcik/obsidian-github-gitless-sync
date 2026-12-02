import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import GithubClient, { NetworkError } from "./client";
import Logger from "src/logger";
import { DEFAULT_SETTINGS } from "src/settings/settings";

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<typeof import("obsidian")>()),
  requestUrl: vi.fn(),
}));

const client = () =>
  new GithubClient(
    { ...DEFAULT_SETTINGS, githubOwner: "o", githubRepo: "r" },
    { error: async () => {} } as unknown as Logger,
  );

describe("GithubClient", () => {
  beforeEach(() => {
    vi.mocked(requestUrl).mockReset();
  });

  it("fails with a NetworkError when GitHub can't be reached", async () => {
    vi.mocked(requestUrl).mockRejectedValue(
      new Error("net::ERR_INTERNET_DISCONNECTED"),
    );
    const err = await client()
      .getBlob({ sha: "abc" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(String(err)).toBe("Error: net::ERR_INTERNET_DISCONNECTED");
  });

  it("doesn't fail with a NetworkError on an error status", async () => {
    vi.mocked(requestUrl).mockResolvedValue({ status: 401 } as never);
    const err = await client()
      .getBlob({ sha: "abc" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NetworkError);
  });
});
