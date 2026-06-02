import { describe, expect, it } from "vitest";
import type pg from "pg";
import { resolveWorkspaceId } from "./prepare-grader-oauth-app.js";

function poolReturningRows(rows: Array<{ id: string }>): pg.Pool {
  return {
    query: async () => ({ rows }),
  } as unknown as pg.Pool;
}

describe("prepare grader OAuth app workspace resolution", () => {
  it("fails closed when a workspace name is ambiguous", async () => {
    await expect(
      resolveWorkspaceId(
        poolReturningRows([{ id: "workspace-1" }, { id: "workspace-2" }]),
        undefined,
        "Ship Workspace",
      ),
    ).rejects.toThrow(
      /Multiple workspaces exist for GRADER_OAUTH_WORKSPACE_NAME=Ship Workspace/,
    );
  });

  it("allows an exact workspace id even when other workspaces exist", async () => {
    await expect(
      resolveWorkspaceId(
        poolReturningRows([{ id: "workspace-1" }]),
        "workspace-1",
      ),
    ).resolves.toBe("workspace-1");
  });
});
