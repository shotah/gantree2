import { beforeEach, describe, expect, it, vi } from "vitest";
import { openRegistry } from "@/lib/agents/registry";
import { openSettings } from "@/lib/door/settingsStore";
import { memorySql } from "../../door/memorySql";

const door = vi.hoisted(() => {
  const env: Record<string, unknown> = {};
  return { env };
});

vi.mock("@/lib/door/runtime", () => ({
  doorEnv: () => door.env,
}));

import { GET as listAgents, POST as createAgent } from "@/app/api/agents/route";
import { DELETE as removeAgent, GET as readAgent } from "@/app/api/agents/[slug]/route";
import { GET as readConfig } from "@/app/api/agents/[slug]/config/route";
import { GET as readSelf, PUT as writeSelf } from "@/app/api/agents/[slug]/self/route";
import {
  DELETE as removePersona,
  GET as readPersona,
  PUT as writePersona,
} from "@/app/api/agents/[slug]/persona/route";
import { GET as readStatus } from "@/app/api/agents/[slug]/status/route";
import { POST as restartAgent } from "@/app/api/agents/[slug]/restart/route";
import { GET as readLog } from "@/app/api/agents/[slug]/log/route";
import { GET as readUsers } from "@/app/api/agents/[slug]/users/route";
import { GET as readBearer } from "@/app/api/agents/[slug]/bearer/route";
import { GET as readSamples } from "@/app/api/samples/route";

const ADA = "118212345678901234567";

function admin(path: string, method = "GET", body?: string) {
  return new Request(`https://g.test${path}`, {
    method,
    headers: {
      "x-gantree-sub": ADA,
      "x-gantree-email": "ada@example.com",
      "x-gantree-role": "admin",
      "x-gantree-agents": "",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body,
  });
}

describe("agent routes", () => {
  beforeEach(() => {
    const sql = memorySql();
    const users = openSettings(sql, () => 1);
    const agents = openRegistry(sql, () => 1);
    door.env = {
      SETTINGS: {
        getByName: () => ({
          listAgents: () => agents.list(),
          getAgent: (slug: string) => agents.get(slug),
          createAgent: (input: { slug: unknown; name?: unknown; tags?: unknown }, actor: string) =>
            agents.create(input, actor),
          deleteAgent: (slug: string, actor: string) => agents.remove(slug, actor),
          setAgentEnabled: (slug: string, enabled: boolean, actor: string) =>
            agents.setEnabled(slug, enabled, actor),
          deleteSamplesForAgent: (agent: string) => users.deleteSamplesForAgent(agent),
          removeSlugFromOperators: (slug: string) => users.removeSlugFromOperators(slug),
          listSamples: (query?: { agent?: string }) => users.listSamples(query),
        }),
      },
      AGENT: {
        idFromName: (name: string) => ({ toString: () => name }),
        get: () => ({
          fetch: (req: Request) => {
            const op = req.headers.get("X-Chat-Op");
            if (op === "bearer") {
              return Response.json({ bearer: "room-secret" });
            }
            if (op === "allow") {
              return Response.json({ users: [] });
            }
            if (op === "destroy" || op === "pause") {
              return new Response(null, { status: 204 });
            }
            if (op === "status" || op === "restart") {
              return Response.json({
                state: "starting",
                since: null,
                version: "0.0.0",
                lastTurnAt: null,
                lastTurn: null,
                plugins: [],
                published: [],
                skipped: [],
                lastError: null,
                perf: { turns: 0, prompt: 0, completion: 0, errors: 0 },
              });
            }
            return Promise.resolve(
              Response.json({
                envKeys: [],
                mcp: "",
                persona: "",
                updatedAt: null,
                recreate: false,
              }),
            );
          },
        }),
      },
    };
  });

  it("wires list, create, read, and the room ops", async () => {
    const slug = { params: Promise.resolve({ slug: "kit" }) };
    expect(
      (
        await createAgent(
          admin("/api/agents", "POST", JSON.stringify({ slug: "kit", name: "Kit" })),
        )
      ).status,
    ).toBe(201);
    expect((await listAgents(admin("/api/agents"))).status).toBe(200);
    expect((await readAgent(admin("/api/agents/kit"), slug)).status).toBe(200);
    expect((await readConfig(admin("/api/agents/kit/config"), slug)).status).toBe(200);
    expect((await readSelf(admin("/api/agents/kit/self"), slug)).status).toBe(200);
    expect(
      (
        await writeSelf(
          admin("/api/agents/kit/self", "PUT", JSON.stringify({ text: "- dry" })),
          slug,
        )
      ).status,
    ).toBe(200);
    expect((await readPersona(admin("/api/agents/kit/persona"), slug)).status).toBe(200);
    expect(
      (
        await writePersona(
          admin(
            "/api/agents/kit/persona",
            "PUT",
            JSON.stringify({ name: "PERSONA.md", text: "Be brief." }),
          ),
          slug,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await removePersona(
          admin("/api/agents/kit/persona", "DELETE", JSON.stringify({ name: "PERSONA.md" })),
          slug,
        )
      ).status,
    ).toBe(200);
    expect((await readStatus(admin("/api/agents/kit/status"), slug)).status).toBe(200);
    expect((await restartAgent(admin("/api/agents/kit/restart", "POST"), slug)).status).toBe(200);
    expect((await readLog(admin("/api/agents/kit/log"), slug)).status).toBe(200);
    expect((await readUsers(admin("/api/agents/kit/users"), slug)).status).toBe(200);
    expect((await readSamples(admin("/api/samples"))).status).toBe(200);
    expect((await removeAgent(admin("/api/agents/kit", "DELETE"), slug)).status).toBe(204);
  });

  it("hands the room bearer to an admin only on the loopback dev door", async () => {
    const slug = { params: Promise.resolve({ slug: "kit" }) };
    expect((await readBearer(admin("/api/agents/kit/bearer"), slug)).status).toBe(404);
    door.env.GANTREE_DEV_USER = `${ADA}:ada@example.com`;
    expect((await readBearer(admin("/api/agents/kit/bearer"), slug)).status).toBe(404);
    const local = new Request("http://127.0.0.1:3000/api/agents/kit/bearer", {
      headers: admin("/x").headers,
    });
    const res = await readBearer(local, slug);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bearer: "room-secret" });
  });
});
