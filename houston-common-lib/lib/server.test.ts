import { okAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { ExitedProcess } from "@/process";
import { Server } from "@/server";

describe("Server group cache", () => {
  it("refreshes the group list after creating a group", async () => {
    const server = new Server();
    const encoder = new TextEncoder();
    let groupExists = false;
    vi.spyOn(server, "execute").mockImplementation((command) => {
      if (command.argv[0] === "groupadd") groupExists = true;
      const output =
        command.argv[0] === "getent" && groupExists ? "root:x:0:\nsmbusers:x:1001:\n" : "root:x:0:\n";
      return okAsync(new ExitedProcess(server, command, 0, encoder.encode(output), ""));
    });

    await server.getLocalGroups();
    const created = await server.createGroup("smbusers");

    expect(created.isOk()).toBe(true);
    expect((await server.getGroupByName("smbusers")).isOk()).toBe(true);
  });
});
