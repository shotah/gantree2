import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHARS } from "@/harness/persona";
import { maxChars } from "@/harness/selfnote/stamp";
import { CONFIG_STORE_KEY } from "@/lib/agents/config";
import { STATUS_STORE_KEY } from "@/lib/agents/status";
import { openOAuthCatch, sessionKey } from "@/lib/door/session";
import { HELD_DRAFT_TTL_MS } from "@/lib/chat/draft";
import type { WireFrame } from "@/lib/chat/frame";
import { QUEUE_STORE_PREFIX, type Queued } from "@/lib/chat/queue";
import { asTranscript, transcriptStoreKey } from "@/lib/chat/transcript";
import { socketTags } from "@/lib/chat/tags";
import { PUSH_STORE_PREFIX } from "@/lib/chat/push/subscription";
import { encodeBase64Url, generateVapidKeys } from "@/lib/chat/push/vapid";

const roomMock = vi.hoisted(() => {
  const harness: {
    handleInbound: ReturnType<typeof vi.fn>;
    alarm: ReturnType<typeof vi.fn>;
    nextAlarm: ReturnType<typeof vi.fn>;
    announce: ReturnType<typeof vi.fn>;
    authStart: ReturnType<typeof vi.fn>;
    authFinish: ReturnType<typeof vi.fn>;
    idle?: (now: number, anchorMs: number) => { stop: boolean; wakeAt: number };
  } = {
    handleInbound: vi.fn(async (_frame: object, _emit: (frame: object) => void) => undefined),
    alarm: vi.fn(async (_emit: (frame: object) => void) => null as number | null),
    nextAlarm: vi.fn(() => null as number | null),
    announce: vi.fn(async (_emit: (frame: object) => void) => undefined),
    authStart: vi.fn(
      async (_plugin: string, _redirect: string, _state: string): Promise<{ url: string } | null> =>
        null,
    ),
    authFinish: vi.fn(async () => undefined),
  };
  return {
    harness,
    openRoomBrain: vi.fn(async () => harness),
    dropRoomBrain: vi.fn(),
  };
});

vi.mock("@/harness/room", () => ({
  openRoomBrain: roomMock.openRoomBrain,
  dropRoomBrain: roomMock.dropRoomBrain,
}));

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    protected ctx: unknown;
    protected env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.stubGlobal(
  "WebSocketRequestResponsePair",
  class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  },
);

const { Agent } = await import("@/edge/agent.do");

const OPEN = 1;
const CLOSING = 2;

/** Mirrors workerd: `send()` on a socket past OPEN throws synchronously. */
class FakeSocket {
  readyState = OPEN;
  sent: string[] = [];
  closeCode?: number;

  send(body: string): void {
    if (this.readyState !== OPEN) {
      throw new TypeError("Can't call WebSocket send() after close().");
    }
    this.sent.push(body);
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = CLOSING;
  }

  frames(): WireFrame[] {
    return this.sent.map((s) => JSON.parse(s) as WireFrame);
  }

  kinds(): (string | undefined)[] {
    return this.frames().map((f) => f.kind);
  }
}

class FakeStorage {
  rows = new Map<string, unknown>();

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(this.rows.get(key) as T | undefined);
  }

  put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.rows.delete(key));
  }

  list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    const keys = [...this.rows.keys()].sort((a, b) => a.localeCompare(b));
    for (const k of keys) {
      if (!opts?.prefix || k.startsWith(opts.prefix)) {
        out.set(k, this.rows.get(k) as T);
      }
    }
    return Promise.resolve(out);
  }

  alarmAt: number | null = null;

  setAlarm(at: number): Promise<void> {
    this.alarmAt = at;
    return Promise.resolve();
  }

  deleteAlarm(): Promise<void> {
    this.alarmAt = null;
    return Promise.resolve();
  }

  deleteAll(): Promise<void> {
    this.rows.clear();
    this.alarmAt = null;
    return Promise.resolve();
  }

  queued(): Queued[] {
    return [...this.rows.entries()]
      .filter(([k]) => k.startsWith(QUEUE_STORE_PREFIX))
      .map(([, v]) => v as Queued);
  }
}

/**
 * Enough of `DurableObjectState` for the mailbox. Like the real thing,
 * `getWebSockets` keeps listing a socket after `close()` until the peer
 * answers — that half-open socket is the one an unguarded fan trips over.
 */
class FakeState {
  storage = new FakeStorage();
  private readonly sockets: { ws: FakeSocket; tags: string[] }[] = [];

  setWebSocketAutoResponse(): void {}

  acceptWebSocket(ws: FakeSocket, tags: string[]): void {
    this.sockets.push({ ws, tags });
  }

  getWebSockets(tag?: string): FakeSocket[] {
    return this.sockets.filter((s) => tag == null || s.tags.includes(tag)).map((s) => s.ws);
  }

  getTags(ws: FakeSocket): string[] {
    return this.sockets.find((s) => s.ws === ws)?.tags ?? [];
  }
}

type Ctx = ConstructorParameters<typeof Agent>[0];
type Flushable = { flush(ws: FakeSocket, role: "phone" | "crane", userId?: string): Promise<void> };

function room(env: Record<string, unknown> = {}) {
  const state = new FakeState();
  const box = new Agent(state as unknown as Ctx, env);
  const crane = new FakeSocket();
  state.acceptWebSocket(crane, socketTags({ role: "crane", rateId: "bearer:kit" }));
  const phone = (sub: string): FakeSocket => {
    const ws = new FakeSocket();
    state.acceptWebSocket(ws, socketTags({ role: "phone", rateId: `sub:${sub}`, userId: sub }));
    return ws;
  };
  const say = (ws: FakeSocket, frame: object): Promise<void> =>
    box.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(frame));
  const connect = (ws: FakeSocket, sub?: string): Promise<void> =>
    (box as unknown as Flushable).flush(ws, "phone", sub);
  return { state, box, crane, phone, say, connect };
}

describe("Agent fan-out", () => {
  it("skips a half-open sibling socket so the live one still gets typing, draft, reply", async () => {
    const { crane, phone, say } = room();
    const stale = phone("1182");
    stale.close(); // Cab's cancel()ed sweep socket, still listed by getWebSockets
    const live = phone("1182");

    await say(crane, { kind: "typing", user_id: "1182" });
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });
    await say(crane, { kind: "reply", user_id: "1182", text: "Looks like rain." });

    expect(stale.sent).toEqual([]);
    expect(live.kinds()).toEqual(["typing", "draft", "reply"]);
    expect(live.frames()[2]?.text).toBe("Looks like rain.");
  });

  it("survives a socket that reports OPEN but throws on send", async () => {
    const { crane, phone, say } = room();
    const flaky = phone("1182");
    flaky.send = () => {
      throw new TypeError("Can't call WebSocket send() after close().");
    };
    const live = phone("1182");

    await expect(
      say(crane, { kind: "draft", user_id: "1182", text: "Hello" }),
    ).resolves.toBeUndefined();
    await say(crane, { kind: "reply", user_id: "1182", text: "Hello there." });

    expect(live.kinds()).toEqual(["draft", "reply"]);
  });

  it("hands a phone inbound to the harness when every crane socket is stale", async () => {
    roomMock.harness.handleInbound.mockClear();
    const { state, crane, phone, say } = room();
    crane.close();
    const ada = phone("1182");

    await say(ada, { id: "m1", text: "are you there" });

    expect(state.storage.queued().filter((q) => q.to === "crane")).toEqual([]);
    expect(ada.kinds()).toEqual(["ack"]);
    expect(roomMock.harness.handleInbound).toHaveBeenCalledTimes(1);
    expect(roomMock.harness.handleInbound.mock.calls[0]?.[0]).toMatchObject({
      kind: "inbound",
      id: "m1",
      text: "are you there",
      user_id: "1182",
    });
  });

  it("announces a room notice past a stale socket", async () => {
    const { state, box, phone } = room();
    const stale = phone("1182");
    stale.close();
    const live = phone("7");

    const res = await box.fetch(
      new Request("https://agent/", {
        method: "PUT",
        headers: { "X-Chat-Op": "theme", "content-type": "application/json" },
        body: JSON.stringify({ theme: "siren" }),
      }),
    );

    expect(res.ok).toBe(true);
    expect(stale.sent).toEqual([]);
    expect(live.frames()).toEqual([{ kind: "theme", theme: "siren" }]);
    expect(state.storage.rows.get("theme")).toBe("siren");
  });

  it("reads a retired room theme as cleared and does not flush it", async () => {
    const { state, box, phone, connect } = room();
    await state.storage.put("theme", "noir");

    const got = await box.fetch(
      new Request("https://agent/", {
        method: "GET",
        headers: { "X-Chat-Op": "theme" },
      }),
    );
    expect(got.ok).toBe(true);
    expect((await got.json<{ theme: string | null }>()).theme).toBeNull();

    const refused = await box.fetch(
      new Request("https://agent/", {
        method: "PUT",
        headers: { "X-Chat-Op": "theme", "content-type": "application/json" },
        body: JSON.stringify({ theme: "noir" }),
      }),
    );
    expect(refused.status).toBe(400);

    const ada = phone("1182");
    await connect(ada, "1182");
    expect(ada.sent.join("\n")).not.toContain('"kind":"theme"');
  });
});

describe("Agent junk frames", () => {
  it("drops a blank draft when no draft is held", async () => {
    const { crane, phone, say } = room();
    const ada = phone("1182");

    await say(crane, { kind: "draft", user_id: "1182" });
    await say(crane, { kind: "draft", user_id: "1182", text: "   " });

    expect(ada.sent).toEqual([]);
  });

  it("forwards a blank draft as the clear while a draft is held, then forgets it", async () => {
    const { crane, phone, say, connect } = room();
    const ada = phone("1182");

    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });
    await say(crane, { kind: "draft", user_id: "1182" }); // crane Discard: cancel / empty turn
    await say(crane, { kind: "draft", user_id: "1182", text: " " }); // second blank: nothing held, noise

    expect(ada.frames()).toEqual([
      { kind: "draft", user_id: "1182", text: "Looks like" },
      { kind: "draft", user_id: "1182", text: "" },
    ]);

    const back = phone("1182");
    await connect(back, "1182");
    expect(back.sent).toEqual([]);
  });

  it("refuses an empty reply as a bad frame and stores nothing", async () => {
    const { state, crane, phone, say } = room();
    const ada = phone("1182");

    await say(crane, { kind: "reply", user_id: "1182", id: "r9", text: "  " });

    expect(crane.frames()).toEqual([{ kind: "error", text: "bad frame", id: "r9" }]);
    expect(ada.sent).toEqual([]);
    expect(state.storage.rows.size).toBe(0);
  });

  it("still passes a reply that is only a photo", async () => {
    const { crane, phone, say } = room();
    const ada = phone("1182");

    await say(crane, {
      kind: "reply",
      user_id: "1182",
      images: [{ url: "https://cdn.example/rain.jpg" }],
    });

    expect(ada.kinds()).toEqual(["reply"]);
    expect(ada.frames()[0]?.images?.[0]?.url).toBe("https://cdn.example/rain.jpg");
  });
});

describe("Agent harness rate", () => {
  it("does not spend the crane's bucket on typing or draft", async () => {
    const { crane, phone, say } = room();
    const ada = phone("1182");

    for (let i = 0; i < 40; i += 1) {
      await say(crane, { kind: "typing", user_id: "1182" });
      await say(crane, { kind: "draft", user_id: "1182", text: `token ${i}` });
    }
    await say(crane, { kind: "reply", user_id: "1182", text: "done" });

    expect(crane.sent).toEqual([]);
    expect(ada.kinds().at(-1)).toBe("reply");
    expect(ada.kinds().filter((k) => k === "typing")).toHaveLength(40);
  });

  it("still meters turns", async () => {
    const { crane, phone, say } = room();
    phone("1182");

    for (let i = 0; i < 30; i += 1) {
      await say(crane, { kind: "reply", user_id: "1182", text: `turn ${i}` });
    }
    expect(crane.sent).toEqual([]);
    await say(crane, { kind: "reply", user_id: "1182", text: "one more" });
    expect(crane.frames()).toEqual([{ kind: "error", text: "rate" }]);
  });
});

describe("Agent seen acks", () => {
  it("copies a phone's seen ack to that human's other mouths, not the sender, not another human", async () => {
    const { crane, phone, say } = room();
    const pwa = phone("1182");
    const cab = phone("1182");
    const bob = phone("7");

    await say(pwa, { kind: "ack", since: "4", seen: true });

    expect(cab.frames()).toEqual([{ kind: "ack", seen: true, user_id: "1182", since: "4" }]);
    expect(pwa.sent).toEqual([]);
    expect(bob.sent).toEqual([]);
    expect(crane.frames()).toEqual([{ kind: "ack", since: "4", seen: true, user_id: "1182" }]);
  });

  it("keeps a bare seen ack away from the crane", async () => {
    const { crane, phone, say } = room();
    const pwa = phone("1182");
    const cab = phone("1182");

    await say(pwa, { kind: "ack", seen: true });

    expect(cab.frames()).toEqual([{ kind: "ack", seen: true, user_id: "1182" }]);
    expect(crane.sent).toEqual([]);
  });

  it("never copies a plain delivery ack", async () => {
    const { crane, phone, say } = room();
    const pwa = phone("1182");
    const cab = phone("1182");

    await say(pwa, { kind: "ack", since: "4" });
    await say(pwa, { kind: "ack", id: "m1" });

    expect(cab.sent).toEqual([]);
    expect(crane.kinds()).toEqual(["ack", "ack"]);
  });

  it("acks a seen reply id for the phone like any ack", async () => {
    const { state, crane, phone, say } = room();
    const pwa = phone("1182");
    await say(crane, { kind: "reply", id: "r1", user_id: "1182", text: "Rain." });
    expect(state.storage.queued().some((q) => q.id === "r1" && q.to === "phone")).toBe(true);

    await say(pwa, { kind: "ack", id: "r1", seen: true });

    expect(state.storage.queued().some((q) => q.id === "r1")).toBe(false);
  });
});

describe("Agent held draft", () => {
  it("hands the latest draft back to a phone that connects mid-answer", async () => {
    const { crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks" });
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like rain" });

    const back = phone("1182");
    await connect(back, "1182");
    expect(back.frames()).toEqual([{ kind: "draft", user_id: "1182", text: "Looks like rain" }]);

    const other = phone("7");
    await connect(other, "7");
    expect(other.sent).toEqual([]);

    const anon = phone("");
    await connect(anon);
    expect(anon.sent).toEqual([]);
  });

  it("forgets the draft once the reply lands", async () => {
    const { crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });
    await say(crane, { kind: "reply", user_id: "1182", text: "Looks like rain." });

    const back = phone("1182");
    await connect(back, "1182");

    expect(back.kinds()).not.toContain("draft");
    expect(back.frames().some((f) => f.kind === "reply" && f.text === "Looks like rain.")).toBe(
      true,
    );
  });

  it("forgets the draft on an error for that human", async () => {
    const { crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });
    await say(crane, { kind: "error", user_id: "1182", text: "tool failed" });

    const back = phone("1182");
    await connect(back, "1182");

    expect(back.kinds()).not.toContain("draft");
  });

  it("forgets every held draft when the last crane socket goes", async () => {
    const { box, crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });
    await say(crane, { kind: "draft", user_id: "7", text: "Two days" });

    crane.close();
    await box.webSocketClose(crane as unknown as WebSocket);

    const ada = phone("1182");
    await connect(ada, "1182");
    const bob = phone("7");
    await connect(bob, "7");
    expect(ada.sent).toEqual([]);
    expect(bob.sent).toEqual([]);
  });

  it("forgets on a crane socket error too", async () => {
    const { box, crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });

    await box.webSocketError(crane as unknown as WebSocket);

    const ada = phone("1182");
    await connect(ada, "1182");
    expect(ada.sent).toEqual([]);
  });

  it("keeps the draft when a fresh-dial crane socket closes while the main one is up", async () => {
    const { state, box, crane, phone, say, connect } = room();
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });

    const dial = new FakeSocket();
    state.acceptWebSocket(dial, socketTags({ role: "crane", rateId: "bearer:kit" }));
    dial.close();
    await box.webSocketClose(dial as unknown as WebSocket);

    const ada = phone("1182");
    await connect(ada, "1182");
    expect(ada.frames()).toEqual([{ kind: "draft", user_id: "1182", text: "Looks like" }]);
  });

  it("does not forget when a phone socket goes", async () => {
    const { box, crane, phone, say, connect } = room();
    const first = phone("1182");
    await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });

    first.close();
    await box.webSocketClose(first as unknown as WebSocket);

    const back = phone("1182");
    await connect(back, "1182");
    expect(back.frames()).toEqual([{ kind: "draft", user_id: "1182", text: "Looks like" }]);
  });

  it("expires a held draft after 60 s with no words and no typing; typing is life", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { crane, phone, say, connect } = room();
      await say(crane, { kind: "draft", user_id: "1182", text: "Looks like" });

      vi.setSystemTime(1_000_000 + 50_000);
      await say(crane, { kind: "typing", user_id: "1182" });

      vi.setSystemTime(1_000_000 + 100_000); // 100 s after the words, 50 s after the chip
      const alive = phone("1182");
      await connect(alive, "1182");
      expect(alive.frames()).toEqual([{ kind: "draft", user_id: "1182", text: "Looks like" }]);

      vi.setSystemTime(1_000_000 + 50_000 + HELD_DRAFT_TTL_MS + 1);
      const ghost = phone("1182");
      await connect(ghost, "1182");
      expect(ghost.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Agent round-trip push test", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The push service's answer. A spy, not a stub — the file-level socket stub must survive. */
  function pushServiceSays(status: number, onUrl?: (url: string) => void) {
    return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      onUrl?.(url);
      return Promise.resolve(new Response(null, { status }));
    });
  }

  async function vapidEnv(): Promise<Record<string, string>> {
    const keys = await generateVapidKeys();
    return {
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: JSON.stringify(keys.privateJwk),
      VAPID_SUBJECT: "mailto:ada@example.com",
    };
  }

  async function clientSub(endpoint: string) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    return { endpoint, keys: { p256dh: encodeBase64Url(raw), auth: encodeBase64Url(auth) } };
  }

  function pushOp(method: string, sub: string, body: object): Request {
    return new Request("https://agent/push", {
      method,
      headers: { "X-Chat-Op": "push", "X-Chat-Sub": sub, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("pushes a real test card to this human's rows and reports the push service's answer", async () => {
    const { state, box } = room(await vapidEnv());
    const subscription = await clientSub("https://fcm.googleapis.com/fcm/send/ada-phone");
    expect((await box.fetch(pushOp("PUT", "1182", { slug: "kit", subscription }))).ok).toBe(true);
    const bob = await clientSub("https://fcm.googleapis.com/fcm/send/bob-phone");
    expect((await box.fetch(pushOp("PUT", "7", { slug: "kit", subscription: bob }))).ok).toBe(true);

    const pushService = pushServiceSays(201, (url) => expect(url).toBe(subscription.endpoint));
    const ok = await box.fetch(pushOp("POST", "1182", { slug: "kit" }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ rows: 1, ok: 1, gone: 0, fail: 0, statuses: [] });
    expect(pushService).toHaveBeenCalledOnce();

    pushServiceSays(403);
    const refused = await box.fetch(pushOp("POST", "1182", { slug: "kit" }));
    expect(await refused.json()).toEqual({ rows: 1, ok: 0, gone: 0, fail: 1, statuses: [403] });

    pushServiceSays(410);
    const gone = await box.fetch(pushOp("POST", "1182", { slug: "kit" }));
    expect(await gone.json()).toEqual({ rows: 1, ok: 0, gone: 1, fail: 0, statuses: [] });
    const left = [...state.storage.rows.keys()].filter((k) => k.startsWith(PUSH_STORE_PREFIX));
    expect(left).toHaveLength(1);
    expect(left[0]).toContain(":7:");

    const empty = await box.fetch(pushOp("POST", "1182", { slug: "kit" }));
    expect(await empty.json()).toEqual({ rows: 0, ok: 0, gone: 0, fail: 0, statuses: [] });
  });

  it("is 404 without VAPID keys and 400 on a junk body", async () => {
    const bare = room();
    expect((await bare.box.fetch(pushOp("POST", "1182", { slug: "kit" }))).status).toBe(404);
    const keyed = room(await vapidEnv());
    expect((await keyed.box.fetch(pushOp("POST", "1182", { slug: "nope!" }))).status).toBe(400);
  });
});

describe("Agent aims board", () => {
  const board = [
    {
      area: "training",
      sentence: "gym 3 mornings/wk",
      rating30: 1.4,
      sum7: 6,
      streak: 2,
      note: "asked",
      days: [],
    },
  ];

  it("stores the crane's board, fans it to phones, and replays it on connect after cmds", async () => {
    const { state, crane, phone, say, connect } = room();
    const ada = phone("1182");
    await say(crane, {
      kind: "cmds",
      commands: [{ name: "aims", hint: "goals and progress", args: true }],
    });
    const links = [{ a: "training", b: "weight", r: 0.38, n: 12 }];
    await say(crane, {
      kind: "aims",
      aims: [...board, { area: "junk" }],
      links: [...links, { a: "x" }],
    });

    expect(ada.frames().at(-1)).toEqual({ kind: "aims", aims: board, links });
    expect(state.storage.rows.get("aims")).toBe(
      JSON.stringify({ kind: "aims", aims: board, links }),
    );

    const fresh = phone("1182");
    await connect(fresh, "1182");
    expect(fresh.kinds().slice(0, 2)).toEqual(["cmds", "aims"]);
  });

  it("an empty board is a real frame — stored and sent so a screen clears", async () => {
    const { state, crane, phone, say, connect } = room();
    const ada = phone("1182");
    await say(crane, { kind: "aims", aims: board });
    await say(crane, { kind: "aims", aims: [] });

    expect(ada.frames().at(-1)).toEqual({ kind: "aims", aims: [] });
    expect(state.storage.rows.get("aims")).toBe(JSON.stringify({ kind: "aims", aims: [] }));
    const fresh = phone("1182");
    await connect(fresh, "1182");
    expect(fresh.frames().find((f) => f.kind === "aims")).toEqual({ kind: "aims", aims: [] });
  });

  it("a board naming a human goes only to that human and wins over the room board on connect", async () => {
    const { crane, phone, say, connect } = room();
    const ada = phone("1182");
    const bob = phone("7");
    await say(crane, { kind: "aims", aims: [] });
    ada.sent.length = 0;
    bob.sent.length = 0;
    await say(crane, { kind: "aims", user_id: "1182", aims: board });

    expect(ada.frames()).toEqual([{ kind: "aims", aims: board, user_id: "1182" }]);
    expect(bob.sent).toEqual([]);

    const adaAgain = phone("1182");
    await connect(adaAgain, "1182");
    expect(adaAgain.frames().filter((f) => f.kind === "aims")).toEqual([
      { kind: "aims", aims: board, user_id: "1182" },
    ]);
    const bobAgain = phone("7");
    await connect(bobAgain, "7");
    expect(bobAgain.frames().filter((f) => f.kind === "aims")).toEqual([
      { kind: "aims", aims: [] },
    ]);
  });

  it("refuses a board from a phone", async () => {
    const { crane, phone, say } = room();
    const ada = phone("1182");
    await say(ada, { kind: "aims", aims: board });
    expect(ada.frames()).toEqual([{ kind: "error", text: "bad frame" }]);
    expect(crane.sent).toEqual([]);
  });
});

describe("Agent tasks board", () => {
  const list = [
    { id: 412, slug: "dentist", text: "call to book a cleaning", at: "2026-09-23" },
    { id: 418, slug: "passport", text: "renew, by Oct 15", at: "2026-09-26" },
  ];

  it("stores the crane's list, fans it to phones, and replays it on connect after aims", async () => {
    const { state, crane, phone, say, connect } = room();
    const ada = phone("1182");
    await say(crane, {
      kind: "cmds",
      commands: [{ name: "todo", hint: "pocket list", args: true }],
    });
    await say(crane, { kind: "aims", aims: [] });
    await say(crane, { kind: "todo", todo: [...list, { id: "x", slug: "junk" }] });

    expect(ada.frames().at(-1)).toEqual({ kind: "todo", todo: list });
    expect(state.storage.rows.get("todo")).toBe(JSON.stringify({ kind: "todo", todo: list }));

    const fresh = phone("1182");
    await connect(fresh, "1182");
    expect(fresh.kinds().slice(0, 3)).toEqual(["cmds", "aims", "todo"]);
  });

  it("an empty list is a real frame — stored and sent so the drawer clears", async () => {
    const { state, crane, phone, say, connect } = room();
    const ada = phone("1182");
    await say(crane, { kind: "todo", todo: list });
    await say(crane, { kind: "todo", todo: [] });

    expect(ada.frames().at(-1)).toEqual({ kind: "todo", todo: [] });
    expect(state.storage.rows.get("todo")).toBe(JSON.stringify({ kind: "todo", todo: [] }));
    const fresh = phone("1182");
    await connect(fresh, "1182");
    expect(fresh.frames().find((f) => f.kind === "todo")).toEqual({ kind: "todo", todo: [] });
  });

  it("a list naming a human goes only to that human and wins over the room list on connect", async () => {
    const { crane, phone, say, connect } = room();
    const ada = phone("1182");
    const bob = phone("7");
    await say(crane, { kind: "todo", todo: [] });
    ada.sent.length = 0;
    bob.sent.length = 0;
    await say(crane, { kind: "todo", user_id: "1182", todo: list });

    expect(ada.frames()).toEqual([{ kind: "todo", todo: list, user_id: "1182" }]);
    expect(bob.sent).toEqual([]);

    const adaAgain = phone("1182");
    await connect(adaAgain, "1182");
    expect(adaAgain.frames().filter((f) => f.kind === "todo")).toEqual([
      { kind: "todo", todo: list, user_id: "1182" },
    ]);
    const bobAgain = phone("7");
    await connect(bobAgain, "7");
    expect(bobAgain.frames().filter((f) => f.kind === "todo")).toEqual([
      { kind: "todo", todo: [] },
    ]);
  });

  it("refuses a list from a phone; the checkbox is an ordinary /todo done turn", async () => {
    roomMock.harness.handleInbound.mockClear();
    const { crane, phone, say } = room();
    const ada = phone("1182");
    await say(ada, { kind: "todo", todo: list });
    expect(ada.frames()).toEqual([{ kind: "error", text: "bad frame" }]);
    expect(crane.sent).toEqual([]);

    await say(ada, { id: "m1", text: "/todo done 412" });
    expect(crane.sent).toEqual([]);
    expect(ada.frames().at(-1)).toMatchObject({ kind: "ack", id: "m1" });
    expect(roomMock.harness.handleInbound).toHaveBeenCalledTimes(1);
    expect(roomMock.harness.handleInbound.mock.calls[0]?.[0]).toMatchObject({
      kind: "inbound",
      text: "/todo done 412",
      user_id: "1182",
    });
  });
});

describe("Agent reactions", () => {
  it("fans Kit's reaction to the human's mouths, stores it, and hydrates it after the bubble", async () => {
    const { state, crane, phone, say, connect } = room();
    const pwa = phone("1182");
    const cab = phone("1182");
    const bob = phone("7");
    await say(pwa, { id: "m1", text: "thanks!" });

    await say(crane, { kind: "react", user_id: "1182", id: "m1", text: "👍" });

    expect(cab.frames().filter((f) => f.kind === "react")).toEqual([
      { kind: "react", id: "m1", text: "👍", user_id: "1182" },
    ]);
    expect(pwa.frames().filter((f) => f.kind === "react")).toEqual([
      { kind: "react", id: "m1", text: "👍", user_id: "1182" },
    ]);
    expect(bob.sent).toEqual([]);
    expect(state.storage.queued().some((q) => q.kind === "react")).toBe(false);
    expect(state.storage.rows.get("r:1182")).toEqual({ m1: "👍" });

    const fresh = phone("1182");
    await connect(fresh, "1182");
    const kinds = fresh.kinds();
    expect(kinds.indexOf("react")).toBeGreaterThan(kinds.indexOf("inbound"));
    expect(fresh.frames().find((f) => f.kind === "react")).toEqual({
      kind: "react",
      id: "m1",
      text: "👍",
      user_id: "1182",
      replay: true,
    });
  });

  it("hands the human's reaction to their other mouths and the harness, not back to the sender", async () => {
    roomMock.harness.handleInbound.mockClear();
    const { state, crane, phone, say } = room();
    const pwa = phone("1182");
    const cab = phone("1182");
    await say(crane, { kind: "reply", id: "r1", user_id: "1182", text: "Rain at 6." });
    crane.sent.length = 0;
    pwa.sent.length = 0;
    cab.sent.length = 0;

    await say(pwa, { kind: "react", id: "r1", text: "❤️" });

    expect(crane.frames()).toEqual([]);
    expect(cab.frames()).toEqual([{ kind: "react", id: "r1", text: "❤️", user_id: "1182" }]);
    expect(pwa.sent).toEqual([]);
    expect(state.storage.rows.get("r:1182")).toEqual({ r1: "❤️" });
    expect(roomMock.harness.handleInbound).toHaveBeenCalledTimes(1);
    expect(roomMock.harness.handleInbound.mock.calls[0]?.[0]).toMatchObject({
      kind: "react",
      id: "r1",
      text: "❤️",
      user_id: "1182",
    });

    await say(pwa, { kind: "react", id: "r1", text: "" });
    expect(cab.frames().at(-1)).toEqual({ kind: "react", id: "r1", text: "", user_id: "1182" });
    expect(state.storage.rows.has("r:1182")).toBe(false);
    expect(roomMock.harness.handleInbound).toHaveBeenCalledTimes(2);
  });

  it("keeps the latest reaction when no crane socket is up and does not queue it", async () => {
    roomMock.harness.handleInbound.mockClear();
    const { state, box, crane, phone, say } = room();
    const pwa = phone("1182");
    await say(crane, { kind: "reply", id: "r1", user_id: "1182", text: "Rain at 6." });
    await say(crane, { kind: "reply", id: "r2", user_id: "1182", text: "Bring a coat." });
    crane.close();
    pwa.sent.length = 0;

    await say(pwa, { kind: "react", id: "r1", text: "👍" });
    await say(pwa, { kind: "react", id: "r1", text: "❤️" });
    await say(pwa, { kind: "react", id: "r2", text: "🔥" });

    expect(state.storage.queued().filter((q) => q.to === "crane")).toEqual([]);
    expect(pwa.sent).toEqual([]); // no ack for a react, no error either
    expect(state.storage.rows.get("r:1182")).toEqual({ r1: "❤️", r2: "🔥" });
    expect(roomMock.harness.handleInbound).toHaveBeenCalledTimes(3);

    const back = new FakeSocket();
    state.acceptWebSocket(back, socketTags({ role: "crane", rateId: "bearer:kit" }));
    await (box as unknown as Flushable).flush(back, "crane");
    expect(back.frames().filter((f) => f.kind === "react")).toEqual([]);
    expect(state.storage.queued().filter((q) => q.to === "crane")).toEqual([]);
  });

  it("refuses a react without an id or with junk text, and a crane react without a human", async () => {
    const { crane, phone, say } = room();
    const pwa = phone("1182");

    await say(pwa, { kind: "react", text: "👍" });
    await say(pwa, { kind: "react", id: "r1", text: "x\u0000" });
    await say(crane, { kind: "react", id: "m1", text: "👍" });

    expect(pwa.frames()).toEqual([
      { kind: "error", text: "bad frame" },
      { kind: "error", text: "bad frame", id: "r1" },
    ]);
    expect(crane.frames()).toEqual([{ kind: "error", text: "bad frame", id: "m1" }]);
  });

  it("does not spend the crane's turn bucket on a react", async () => {
    const { crane, phone, say } = room();
    const pwa = phone("1182");
    await say(pwa, { id: "m1", text: "hi" });
    pwa.sent.length = 0;
    for (let i = 0; i < 40; i += 1) {
      await say(crane, { kind: "react", user_id: "1182", id: "m1", text: i % 2 ? "👍" : "❤️" });
    }
    expect(pwa.frames().every((f) => f.kind === "react")).toBe(true);
    expect(pwa.frames()).toHaveLength(40);
  });
});

describe("Agent room ops", () => {
  it("stores the harness bearer and the allow list", async () => {
    const directory = {
      rows: new Map<string, string>(),
      get: (key: string) => Promise.resolve(directory.rows.get(key) ?? null),
      put: (key: string, value: string) => {
        directory.rows.set(key, value);
        return Promise.resolve();
      },
      delete: (key: string) => {
        directory.rows.delete(key);
        return Promise.resolve();
      },
    };
    const { state, box, crane, say } = room({
      GOOGLE_CLIENT_ID: "id",
      DIRECTORY: directory,
    });
    const ada = "118212345678901234567";
    await state.storage.put("slug", "kit");
    const kept = new FakeSocket();
    const dropped = new FakeSocket();
    state.acceptWebSocket(
      kept,
      socketTags({
        role: "phone",
        rateId: `sub:${ada}`,
        userId: ada,
        email: "ada@example.com",
        emailVerified: true,
        doorRole: "member",
        chatSlug: "kit",
      }),
    );
    state.acceptWebSocket(
      dropped,
      socketTags({
        role: "phone",
        rateId: "sub:9999999999",
        userId: "9999999999",
        doorRole: "member",
        chatSlug: "kit",
      }),
    );

    const bad = await box.fetch(
      new Request("https://agent/bearer", {
        method: "PUT",
        headers: { "X-Chat-Op": "bearer", "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(bad.status).toBe(400);
    const empty = await box.fetch(
      new Request("https://agent/bearer", {
        method: "POST",
        headers: { "X-Chat-Op": "bearer", "content-type": "application/json" },
        body: JSON.stringify({ bearer: "  " }),
      }),
    );
    expect(empty.status).toBe(400);
    const put = await box.fetch(
      new Request("https://agent/bearer", {
        method: "PUT",
        headers: { "X-Chat-Op": "bearer", "content-type": "application/json" },
        body: JSON.stringify({ bearer: "from-do" }),
      }),
    );
    expect(put.ok).toBe(true);
    const got = await box.fetch(
      new Request("https://agent/bearer", {
        headers: { "X-Chat-Op": "bearer" },
      }),
    );
    expect(await got.json()).toEqual({ bearer: "from-do" });
    const method = await box.fetch(
      new Request("https://agent/bearer", {
        method: "DELETE",
        headers: { "X-Chat-Op": "bearer" },
      }),
    );
    expect(method.status).toBe(405);

    await say(crane, { kind: "allow", users: [{ sub: ada, email: "Ada@Example.com" }] });
    expect(kept.readyState).toBe(OPEN);
    expect(dropped.readyState).toBe(CLOSING);
    expect(dropped.closeCode).toBe(4403);
    const listed = await box.fetch(
      new Request("https://agent/allow", {
        headers: { "X-Chat-Op": "allow" },
      }),
    );
    expect(await listed.json()).toEqual({ users: [{ sub: ada, email: "ada@example.com" }] });
    expect(directory.rows.get(`sub:${ada}`)).toContain("kit");
    expect(state.storage.rows.get("allow.hash")).toBeTruthy();
  });

  it("keeps the first phone frame open for an email-only allow row without a verified tag", async () => {
    const ada = "118212345678901234567";
    const { state, box } = room({ GOOGLE_CLIENT_ID: "id" });
    await state.storage.put("allow", [{ email: "ada@example.com" }]);
    const dial = (email?: string) => {
      const ws = new FakeSocket();
      state.acceptWebSocket(
        ws,
        socketTags({
          role: "phone",
          rateId: `sub:${ada}`,
          userId: ada,
          email,
          emailVerified: false,
          doorRole: "admin",
          chatSlug: "kit",
        }),
      );
      return ws;
    };
    const phone = dial("ada@example.com");
    await box.webSocketMessage(phone as unknown as WebSocket, JSON.stringify({ kind: "ack" }));
    expect(phone.readyState).toBe(OPEN);
    const stranger = dial("eve@example.com");
    await box.webSocketMessage(stranger as unknown as WebSocket, JSON.stringify({ kind: "ack" }));
    expect(stranger.readyState).toBe(CLOSING);
    const untagged = dial();
    await box.webSocketMessage(untagged as unknown as WebSocket, JSON.stringify({ kind: "ack" }));
    expect(untagged.readyState).toBe(CLOSING);
  });

  /** A phone accepted before the deploy, still carrying the retired `dir:1` tag. */
  function indexedPhone(state: FakeState, sub: string, email: string, expMs?: number): FakeSocket {
    const ws = new FakeSocket();
    state.acceptWebSocket(ws, [
      ...socketTags({
        role: "phone",
        rateId: `sub:${sub}`,
        userId: sub,
        email,
        emailVerified: true,
        expMs,
        doorRole: "member",
        chatSlug: "kit",
      }),
      "dir:1",
    ]);
    return ws;
  }

  it("closes a dir:1 phone 4403 when a shorter allow drops it, and keeps one matched by email", async () => {
    const ada = "118212345678901234567";
    const sam = "118212345678901234568";
    const { state, crane, say } = room({ GOOGLE_CLIENT_ID: "id" });
    await state.storage.put("allow", [{ sub: ada }, { email: "sam@example.com" }]);
    const dropped = indexedPhone(state, ada, "ada@example.com");
    const kept = indexedPhone(state, sam, "sam@example.com");
    await say(crane, { kind: "allow", users: [{ email: "sam@example.com" }] });
    expect(dropped.readyState).toBe(CLOSING);
    expect(dropped.closeCode).toBe(4403);
    expect(kept.readyState).toBe(OPEN);
  });

  it("re-checks every dir:1 phone frame: 4403 off the room list, 4401 once the session expired", async () => {
    const ada = "118212345678901234567";
    const sam = "118212345678901234568";
    const { state, box } = room({ GOOGLE_CLIENT_ID: "id" });
    await state.storage.put("allow", [{ email: "sam@example.com" }]);
    const ack = (ws: FakeSocket) =>
      box.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ kind: "ack" }));
    const gone = indexedPhone(state, ada, "ada@example.com");
    await ack(gone);
    expect(gone.closeCode).toBe(4403);
    const listed = indexedPhone(state, sam, "sam@example.com", Date.now() + 60_000);
    await ack(listed);
    expect(listed.readyState).toBe(OPEN);
    const expired = indexedPhone(state, sam, "sam@example.com", Date.now() - 1);
    await ack(expired);
    expect(expired.closeCode).toBe(4401);
  });

  it("serves a face and clears a backdrop", async () => {
    const { box, phone } = room();
    const live = phone("1182");
    const jpeg = new Uint8Array(32);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[2] = 0xff;
    const saved = await box.fetch(
      new Request("https://agent/avatar", {
        method: "PUT",
        headers: { "X-Chat-Op": "avatar" },
        body: jpeg,
      }),
    );
    expect(saved.ok).toBe(true);
    const face = live.frames().at(-1);
    expect(face?.kind).toBe("face");
    const read = await box.fetch(
      new Request("https://agent/avatar", {
        headers: { "X-Chat-Op": "avatar" },
      }),
    );
    expect(read.headers.get("content-type")).toBe("image/jpeg");
    expect(read.headers.get("X-Chat-Rev")).toBeTruthy();
    const again = await box.fetch(
      new Request("https://agent/avatar", {
        headers: { "X-Chat-Op": "avatar", "If-None-Match": read.headers.get("ETag") ?? "" },
      }),
    );
    expect(again.status).toBe(304);
    const junk = await box.fetch(
      new Request("https://agent/avatar", {
        method: "PUT",
        headers: { "X-Chat-Op": "avatar" },
        body: new Uint8Array(32),
      }),
    );
    expect(junk.status).toBe(400);
    const missing = await box.fetch(
      new Request("https://agent/backdrop", {
        headers: { "X-Chat-Op": "backdrop" },
      }),
    );
    expect(missing.status).toBe(404);
    const wall = await box.fetch(
      new Request("https://agent/backdrop", {
        method: "PUT",
        headers: { "X-Chat-Op": "backdrop" },
        body: jpeg,
      }),
    );
    expect(wall.ok).toBe(true);
    const cleared = await box.fetch(
      new Request("https://agent/backdrop", {
        method: "DELETE",
        headers: { "X-Chat-Op": "backdrop" },
      }),
    );
    expect(await cleared.json()).toMatchObject({ ok: true, rev: 0 });
    const noFaceDelete = await box.fetch(
      new Request("https://agent/avatar", {
        method: "DELETE",
        headers: { "X-Chat-Op": "avatar" },
      }),
    );
    expect(noFaceDelete.status).toBe(405);
  });
});

describe("Agent harness ops", () => {
  class Pair {
    0 = new FakeSocket();
    1 = new FakeSocket();
  }

  /** Node's Response rejects status 101. Cloudflare accepts it, with `webSocket`. */
  class SwitchableResponse extends Response {
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      const status = init?.status;
      const rest: ResponseInit = { ...init };
      delete (rest as { webSocket?: unknown }).webSocket;
      super(body, status === 101 ? { ...rest, status: 200 } : rest);
      if (status === 101) {
        Object.defineProperty(this, "status", { value: 101 });
      }
    }
  }

  const realResponse = globalThis.Response;

  function installPairs(): void {
    vi.stubGlobal("WebSocketPair", Pair);
    vi.stubGlobal("Response", SwitchableResponse);
  }

  afterEach(() => {
    vi.stubGlobal("Response", realResponse);
  });

  it("sends config before queued chat and keeps harness frames off phones", async () => {
    installPairs();
    const seen: { agent: string; kind: string; value: number }[] = [];
    const { state, box, crane, phone, say } = room({
      SETTINGS: {
        getByName: () => ({
          addSample: (input: { agent: string; kind: string; value: number }) => {
            seen.push(input);
            return Promise.resolve({ ok: true });
          },
        }),
      },
    });
    await state.storage.put("bearer", "room-secret");
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, {
      env: { LLM_API_KEY: "sekrit" },
      mcp: "toml",
      persona: "be brief",
      updatedAt: 5,
    });
    crane.close();
    const ada = phone("1182");
    await say(ada, { id: "m1", text: "ping" });

    const res = await box.fetch(
      new Request("https://gantree.test/ws/kit?role=crane", {
        headers: {
          Upgrade: "websocket",
          "X-Chat-Role": "crane",
          "X-Chat-Slug": "kit",
          "X-Chat-Rate": "bearer:kit",
        },
      }),
    );
    expect(res.status).toBe(101);
    const fresh = state
      .getWebSockets("role:crane")
      .find((socket) => socket.sent.some((line) => line.includes('"kind":"config"')));
    if (!fresh) {
      throw new Error("missing crane");
    }
    const first = JSON.parse(fresh.sent[0] ?? "{}") as {
      kind?: string;
      env?: { LLM_API_KEY?: string; SNAPSHOT_KEY?: string };
      restore?: unknown;
    };
    expect(first.kind).toBe("config");
    expect(first.env?.LLM_API_KEY).toBe("sekrit");
    expect(first.env?.SNAPSHOT_KEY).toBeUndefined();
    expect(first.restore).toBeUndefined();
    expect(fresh.sent).toHaveLength(1);
    expect(ada.sent.join("")).not.toContain("sekrit");
    expect(ada.sent.join("")).not.toContain('"kind":"config"');

    const before = ada.sent.length;
    await box.webSocketMessage(
      fresh as unknown as WebSocket,
      JSON.stringify({
        kind: "status",
        published: ["maps"],
        skipped: [{ name: "strava", reason: "no_key" }],
      }),
    );
    await box.webSocketMessage(
      fresh as unknown as WebSocket,
      JSON.stringify({
        kind: "perf",
        turn: "t1",
        outcome: "error",
        tokens: { prompt: 11, completion: 4 },
      }),
    );
    await box.webSocketMessage(
      fresh as unknown as WebSocket,
      JSON.stringify({
        kind: "log",
        level: "INFO",
        message: "booted",
        at: "2026-10-10T00:00:00Z",
        dropped: 2,
      }),
    );
    await box.webSocketMessage(
      fresh as unknown as WebSocket,
      JSON.stringify({
        kind: "snapshot",
        stamp: "20261010T120000Z",
        bytes: 3,
      }),
    );
    expect(ada.sent.length).toBe(before);
    expect(seen.map((row) => row.kind)).toEqual(["tokens_prompt", "tokens_completion", "turn"]);

    const status = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await status.json()).toMatchObject({
      state: "needs_keys",
      plugins: [
        { name: "maps", state: "ready" },
        { name: "strava", state: "skipped", reason: "no_key" },
      ],
      published: ["maps"],
      skipped: [{ name: "strava", reason: "no_key" }],
      perf: { turns: 1, prompt: 11, completion: 4, errors: 1 },
    });
    const log = await box.fetch(
      new Request("https://agent/log?after=0", { headers: { "X-Chat-Op": "log" } }),
    );
    expect(await log.json()).toMatchObject({
      lines: [{ level: "info", message: "booted", dropped: 2 }],
      next: 1,
    });

    const view = await box.fetch(
      new Request("https://agent/config", { headers: { "X-Chat-Op": "config" } }),
    );
    const viewBody = await view.json<{ envKeys: string[]; recreate: boolean }>();
    expect(viewBody.envKeys).toEqual(["LLM_API_KEY"]);
    expect(JSON.stringify(viewBody)).not.toContain("sekrit");
    expect(viewBody.recreate).toBe(false);

    const patched = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ env: { LLM_API_KEY: null, OTHER: "x" } }),
      }),
    );
    expect(await patched.json()).toMatchObject({ envKeys: ["OTHER"], recreate: false });

    const started = await box.fetch(
      new Request("https://agent/config", {
        method: "POST",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ started: true }),
      }),
    );
    expect((await started.json<{ recreate: boolean }>()).recreate).toBe(false);
    const drifted = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ env: { OTHER: "y" } }),
      }),
    );
    expect((await drifted.json<{ recreate: boolean }>()).recreate).toBe(true);
  });

  it("lays the house LLM keys under the agent env on the config frame and names them on the view", async () => {
    installPairs();
    const { state, box, crane } = room({
      LLM_MODEL: "house-model",
      LLM_API_KEY: "house-key",
      LLM_BASE_URL: " ",
    });
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, {
      env: { LLM_MODEL: "mine" },
      mcp: "",
      persona: "be brief",
      updatedAt: 5,
    });
    crane.close();
    const res = await box.fetch(
      new Request("https://gantree.test/ws/kit?role=crane", {
        headers: {
          Upgrade: "websocket",
          "X-Chat-Role": "crane",
          "X-Chat-Slug": "kit",
          "X-Chat-Rate": "bearer:kit",
        },
      }),
    );
    expect(res.status).toBe(101);
    const fresh = state
      .getWebSockets("role:crane")
      .find((socket) => socket.sent.some((line) => line.includes('"kind":"config"')));
    const first = JSON.parse(fresh?.sent[0] ?? "{}") as { env?: Record<string, string> };
    expect(first.env).toEqual({ LLM_MODEL: "mine", LLM_API_KEY: "house-key" });

    const view = await box.fetch(
      new Request("https://agent/config", { headers: { "X-Chat-Op": "config" } }),
    );
    const body = await view.text();
    expect(JSON.parse(body)).toMatchObject({
      envKeys: ["LLM_MODEL"],
      house: ["LLM_API_KEY", "LLM_MODEL"],
    });
    expect(body).not.toContain("house-key");
  });

  it("does not reset perf when another crane socket opens, and a closed socket leaves the harness status", async () => {
    installPairs();
    const { state, box, crane } = room();
    crane.close();
    await box.webSocketClose(crane as unknown as WebSocket);
    await state.storage.put("slug", "kit");
    const open = () =>
      box.fetch(
        new Request("https://gantree.test/ws/kit", {
          headers: { Upgrade: "websocket", "X-Chat-Role": "crane", "X-Chat-Slug": "kit" },
        }),
      );
    expect((await open()).status).toBe(101);
    const first = state.getWebSockets("role:crane").find((socket) => socket.readyState === OPEN);
    if (!first) {
      throw new Error("missing crane");
    }
    await box.webSocketMessage(
      first as unknown as WebSocket,
      JSON.stringify({ kind: "status", published: ["math"], skipped: [] }),
    );
    await box.webSocketMessage(
      first as unknown as WebSocket,
      JSON.stringify({ kind: "perf", tokens: { prompt: 1, completion: 1 }, outcome: "ok" }),
    );
    expect((await open()).status).toBe(101);
    const mid = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await mid.json()).toMatchObject({ state: "ready", perf: { turns: 1 } });
    first.close();
    await box.webSocketClose(first as unknown as WebSocket);
    const still = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await still.json()).toMatchObject({ state: "ready", perf: { turns: 1 } });
    for (const socket of state.getWebSockets("role:crane")) {
      if (socket.readyState === OPEN) {
        socket.close();
        await box.webSocketClose(socket as unknown as WebSocket);
      }
    }
    const down = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await down.json()).toMatchObject({ state: "ready", perf: { turns: 1 } });
  });

  it("refuses a phone status frame and answers config and log errors", async () => {
    const { box, crane, phone, say } = room();
    const ada = phone("1182");
    await say(ada, { kind: "status", published: ["maps"] });
    expect(ada.frames()).toEqual([{ kind: "error", text: "bad frame" }]);
    expect(crane.sent).toEqual([]);

    const bad = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config" },
        body: "{",
      }),
    );
    expect(bad.status).toBe(400);
    const method = await box.fetch(
      new Request("https://agent/status", {
        method: "POST",
        headers: { "X-Chat-Op": "status" },
      }),
    );
    expect(method.status).toBe(405);
    const cursor = await box.fetch(
      new Request("https://agent/log?after=nope", { headers: { "X-Chat-Op": "log" } }),
    );
    expect(cursor.status).toBe(400);
    const put = await box.fetch(
      new Request("https://agent/allow", {
        method: "PUT",
        headers: { "X-Chat-Op": "allow", "content-type": "application/json" },
        body: JSON.stringify({
          users: [{ sub: "118212345678901234567", email: "Ada@Example.com" }, "nope"],
        }),
      }),
    );
    expect(await put.json()).toEqual({
      users: [{ sub: "118212345678901234567", email: "ada@example.com" }],
    });
    const missing = await box.fetch(
      new Request("https://agent/allow", {
        method: "PUT",
        headers: { "X-Chat-Op": "allow" },
        body: "{}",
      }),
    );
    expect(missing.status).toBe(400);
  });

  it("records samples through idFromName when getByName is absent", async () => {
    const seen: string[] = [];
    const { state, box, crane, say } = room({
      SETTINGS: {
        idFromName: () => ({ toString: () => "settings" }),
        get: () => ({
          addSample: (input: { kind: string }) => {
            seen.push(input.kind);
            return Promise.resolve({ ok: true });
          },
        }),
      },
    });
    await state.storage.put("slug", "kit");
    await say(crane, { kind: "perf", tokens: { prompt: 2, completion: 0 } });
    expect(seen).toEqual(["tokens_prompt", "tokens_completion", "turn"]);
    const bytes = new TextEncoder().encode(
      JSON.stringify({ kind: "log", level: "warn", message: "bin" }),
    );
    await box.webSocketMessage(
      crane as unknown as WebSocket,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    const log = await box.fetch(
      new Request("https://agent/log", { headers: { "X-Chat-Op": "log" } }),
    );
    expect((await log.json<{ lines: { message: string }[] }>()).lines[0]?.message).toBe("bin");
  });
});

function withoutAt(frame: WireFrame): WireFrame {
  const next = { ...frame };
  delete next.at;
  return next;
}

function nativeConfig() {
  return { env: {}, mcp: "", persona: "", runtime: "native" as const, updatedAt: 1 };
}

describe("Agent native runtime", () => {
  beforeEach(() => {
    roomMock.openRoomBrain.mockReset();
    roomMock.openRoomBrain.mockImplementation(async () => roomMock.harness);
    roomMock.dropRoomBrain.mockReset();
    roomMock.harness.handleInbound.mockReset();
    roomMock.harness.alarm.mockReset();
    roomMock.harness.alarm.mockResolvedValue(null);
    roomMock.harness.nextAlarm.mockReset();
    roomMock.harness.nextAlarm.mockReturnValue(null);
    roomMock.harness.announce.mockReset();
    roomMock.harness.announce.mockResolvedValue(undefined);
    roomMock.harness.authStart.mockReset();
    roomMock.harness.authFinish.mockReset();
    roomMock.harness.authFinish.mockResolvedValue(undefined);
  });

  it("fans a native inbound the way a crane reply does, and does not queue it for the crane", async () => {
    const craneRoom = room();
    const cranePhone = craneRoom.phone("1182");
    const craneSibling = craneRoom.phone("1182");
    await craneRoom.say(cranePhone, { id: "m1", text: "are you there" });
    await craneRoom.say(craneRoom.crane, {
      kind: "reply",
      user_id: "1182",
      id: "r1",
      text: "Looks like rain.",
    });

    roomMock.harness.announce.mockImplementation((emit: (frame: object) => void) => {
      emit({
        kind: "status",
        published: ["math"],
        skipped: [{ name: "strava", reason: "no_key" }],
      });
    });
    roomMock.harness.handleInbound.mockImplementation(
      (frame: object, emit: (frame: object) => void) => {
        expect(frame).toMatchObject({
          kind: "inbound",
          user_id: "1182",
          text: "are you there",
          id: "m1",
        });
        emit({ kind: "reply", user_id: "1182", id: "r1", text: "Looks like rain." });
      },
    );
    roomMock.harness.nextAlarm.mockReturnValue(4_200_000_000_000);
    roomMock.harness.announce.mockClear();

    const native = room();
    await native.state.storage.put("slug", "kit");
    await native.state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    native.crane.close();
    const phone = native.phone("1182");
    const sibling = native.phone("1182");
    await native.say(phone, { id: "m1", text: "are you there" });

    expect(phone.frames().map(withoutAt)).toEqual(cranePhone.frames().map(withoutAt));
    expect(sibling.frames().map(withoutAt)).toEqual(craneSibling.frames().map(withoutAt));
    expect(native.crane.sent).toEqual([]);
    expect(native.state.storage.queued().filter((row) => row.to === "crane")).toEqual([]);

    const phoneQueue = (state: typeof native.state) =>
      state.storage
        .queued()
        .filter((row) => row.to === "phone")
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          seq: row.seq,
          userId: row.userId,
          frame: withoutAt(JSON.parse(row.body) as WireFrame),
        }));
    expect(phoneQueue(native.state)).toEqual(phoneQueue(craneRoom.state));

    const thread = (state: typeof native.state) =>
      asTranscript(state.storage.rows.get(transcriptStoreKey("1182"))).map((row) => ({
        kind: row.kind,
        seq: row.seq,
        userId: row.userId,
        frame: withoutAt(JSON.parse(row.body) as WireFrame),
      }));
    expect(thread(native.state)).toEqual(thread(craneRoom.state));

    const status = await native.box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await status.json()).toMatchObject({
      state: "needs_keys",
      plugins: [
        { name: "math", state: "ready" },
        { name: "strava", state: "skipped", reason: "no_key" },
      ],
      published: ["math"],
      skipped: [{ name: "strava", reason: "no_key" }],
    });
    expect(native.state.storage.alarmAt).toBe(4_200_000_000_000);
    expect(roomMock.harness.announce).toHaveBeenCalledTimes(1);
    const openOpts = (
      roomMock.openRoomBrain.mock.calls as unknown as [unknown, unknown, { onClock?: unknown }][]
    )[0]?.[2];
    expect(typeof openOpts?.onClock).toBe("function");
  });

  it("floors a past nextAlarm when arming after inbound", async () => {
    const past = Date.now() - 60_000;
    roomMock.harness.nextAlarm.mockReturnValue(past);
    const { state, phone, say } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await say(phone("1182"), { id: "m1", text: "wake" });
    expect(state.storage.alarmAt).not.toBe(past);
    expect(state.storage.alarmAt).toBeGreaterThanOrEqual(Date.now());
  });

  it("stops on user idle, disables in settings, and pauses without running cron alarm", async () => {
    const enabledCalls: { slug: string; enabled: boolean; actor: string }[] = [];
    roomMock.harness.idle = vi.fn(() => ({ stop: true, wakeAt: 0 }));
    const twoHourMs = 2 * 3_600_000;
    const { state, box } = room({
      SETTINGS: {
        getByName: () => ({
          setAgentEnabled: (slug: string, enabled: boolean, actor: string) => {
            enabledCalls.push({ slug, enabled, actor });
            return Promise.resolve({ ok: true, agent: { slug, enabled, name: slug } });
          },
        }),
      },
    });
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, { ...nativeConfig(), idleHours: 2 });
    state.storage.alarmAt = Date.now() + 60_000;
    roomMock.harness.alarm.mockClear();
    await box.alarm();
    expect(roomMock.harness.idle).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      twoHourMs,
    );
    expect(enabledCalls).toEqual([{ slug: "kit", enabled: false, actor: "idle" }]);
    expect(roomMock.harness.alarm).not.toHaveBeenCalled();
    expect(state.storage.alarmAt).toBeNull();
    expect(roomMock.dropRoomBrain).toHaveBeenCalled();
    expect(await state.storage.get("agent.paused")).toBe(true);
    const opensAfterStop = roomMock.openRoomBrain.mock.calls.length;
    const enabledAfterStop = enabledCalls.length;
    await box.fetch(new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }));
    expect(roomMock.openRoomBrain.mock.calls.length).toBe(opensAfterStop);
    expect(enabledCalls.length).toBe(enabledAfterStop);
    expect(state.storage.alarmAt).toBeNull();
    delete roomMock.harness.idle;
  });

  it("arms the earlier of harness alarm and idle wake", async () => {
    const idleWake = Date.now() + 2000;
    const far = 9_000_000_000_000;
    roomMock.harness.idle = vi.fn(() => ({ stop: false, wakeAt: idleWake }));
    roomMock.harness.alarm.mockResolvedValue(far);
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await box.alarm();
    expect(state.storage.alarmAt).toBe(idleWake);
    expect(roomMock.harness.alarm).toHaveBeenCalled();
    delete roomMock.harness.idle;
  });

  it("clears the storage alarm when harness.alarm() returns null", async () => {
    roomMock.harness.alarm.mockResolvedValue(null);
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await state.storage.setAlarm(4_200_000_000_000);
    await box.alarm();
    expect(state.storage.alarmAt).toBeNull();
  });

  it("sets the next alarm from alarm()", async () => {
    roomMock.harness.alarm.mockImplementation((emit: (frame: object) => void) => {
      emit({ kind: "push", user_id: "1182", id: "wake", text: "ping" });
      return 9_000_000_000_000;
    });
    const { state, box, phone } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    const ada = phone("1182");
    await box.alarm();
    expect(ada.frames().map(withoutAt)).toEqual([
      expect.objectContaining({ kind: "push", user_id: "1182", id: "wake", text: "ping" }),
    ]);
    expect(state.storage.alarmAt).toBe(9_000_000_000_000);
    const status = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    const body = await status.json<{ state: string; since: number | null }>();
    expect(body.state).toBe("starting");
    expect(body.since).toEqual(expect.any(Number));
  });

  it("re-arms from nextAlarm when harness.alarm() rejects", async () => {
    const nextAt = 9_000_000_000_000;
    roomMock.harness.nextAlarm.mockReturnValue(nextAt);
    roomMock.harness.alarm.mockRejectedValue(new Error("alarm failed"));
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await expect(box.alarm()).resolves.toBeUndefined();
    expect(state.storage.alarmAt).toBe(nextAt);
    expect(state.storage.rows.get("alarm-fail")).toBe(1);
  });

  it("schedules backoff when harness.alarm() rejects and nextAlarm is null", async () => {
    const t0 = Date.now();
    roomMock.harness.nextAlarm.mockReturnValue(null);
    roomMock.harness.alarm.mockRejectedValue(new Error("alarm failed"));
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await state.storage.setAlarm(4_200_000_000_000);
    await expect(box.alarm()).resolves.toBeUndefined();
    const alarmAt = state.storage.alarmAt;
    expect(alarmAt).not.toBeNull();
    if (alarmAt === null) {
      return;
    }
    expect(alarmAt).toBeGreaterThanOrEqual(t0 + 2000);
    expect(alarmAt).toBeLessThanOrEqual(t0 + 2500);
    expect(state.storage.rows.get("alarm-fail")).toBe(1);
  });

  it("uses about 4s backoff on a second consecutive alarm failure", async () => {
    const t0 = Date.now();
    roomMock.harness.nextAlarm.mockReturnValue(null);
    roomMock.harness.alarm.mockRejectedValue(new Error("alarm failed"));
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await state.storage.put("alarm-fail", 1);
    await expect(box.alarm()).resolves.toBeUndefined();
    expect(state.storage.rows.get("alarm-fail")).toBe(2);
    const alarmAt = state.storage.alarmAt;
    expect(alarmAt).not.toBeNull();
    if (alarmAt === null) {
      return;
    }
    expect(alarmAt).toBeGreaterThanOrEqual(t0 + 4000);
    expect(alarmAt).toBeLessThanOrEqual(t0 + 4500);
  });

  it("deletes alarm-fail and arms success time after a failure then success", async () => {
    roomMock.harness.alarm.mockRejectedValueOnce(new Error("alarm failed"));
    roomMock.harness.alarm.mockImplementationOnce((emit: (frame: object) => void) => {
      emit({ kind: "push", user_id: "1182", id: "wake", text: "ping" });
      return 9_000_000_000_000;
    });
    roomMock.harness.nextAlarm.mockReturnValue(null);
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await box.alarm();
    expect(state.storage.rows.get("alarm-fail")).toBe(1);
    await box.alarm();
    expect(state.storage.rows.has("alarm-fail")).toBe(false);
    expect(state.storage.alarmAt).toBe(9_000_000_000_000);
  });

  it("resolves alarm() and schedules backoff when openRoomBrain rejects", async () => {
    const t0 = Date.now();
    roomMock.openRoomBrain.mockRejectedValueOnce(new Error("open failed"));
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await expect(box.alarm()).resolves.toBeUndefined();
    const alarmAt = state.storage.alarmAt;
    expect(alarmAt).not.toBeNull();
    if (alarmAt === null) {
      return;
    }
    expect(alarmAt).toBeGreaterThanOrEqual(t0 + 2000);
    expect(alarmAt).toBeLessThanOrEqual(t0 + 2500);
    expect(state.storage.rows.get("alarm-fail")).toBe(1);
  });

  it("caps backoff at 15 minutes when alarm-fail count is high", async () => {
    const t0 = Date.now();
    const capMs = 15 * 60 * 1000;
    roomMock.harness.nextAlarm.mockReturnValue(null);
    roomMock.harness.alarm.mockRejectedValue(new Error("alarm failed"));
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await state.storage.put("alarm-fail", 20);
    await expect(box.alarm()).resolves.toBeUndefined();
    expect(state.storage.rows.get("alarm-fail")).toBe(21);
    const alarmAt = state.storage.alarmAt;
    expect(alarmAt).not.toBeNull();
    if (alarmAt === null) {
      return;
    }
    expect(alarmAt).toBeGreaterThanOrEqual(t0 + capMs);
    expect(alarmAt).toBeLessThanOrEqual(t0 + capMs + 500);
  });

  it("drops the harness on restart and opens a new one", async () => {
    roomMock.harness.announce.mockImplementation((emit: (frame: object) => void) => {
      emit({
        kind: "status",
        published: ["math"],
        skipped: [{ name: "garmin", reason: "disabled" }],
      });
    });
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());

    const denied = await box.fetch(
      new Request("https://agent/restart", {
        method: "GET",
        headers: { "X-Chat-Op": "restart" },
      }),
    );
    expect(denied.status).toBe(405);

    const first = await box.fetch(
      new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }),
    );
    expect(await first.json()).toMatchObject({
      state: "ready",
      plugins: [
        { name: "math", state: "ready" },
        { name: "garmin", state: "skipped", reason: "disabled" },
      ],
    });
    expect(roomMock.dropRoomBrain).not.toHaveBeenCalled();
    expect(roomMock.openRoomBrain).toHaveBeenCalledTimes(1);

    const cur = await state.storage.get<Record<string, unknown>>(STATUS_STORE_KEY);
    if (!cur) {
      throw new Error("missing status");
    }
    await state.storage.put(STATUS_STORE_KEY, {
      ...cur,
      lastError: { message: "old boot", at: "2026-10-12T03:25:01.549Z" },
    });
    await state.storage.put("chat.keep", "stay");

    const restarted = await box.fetch(
      new Request("https://agent/restart", {
        method: "POST",
        headers: { "X-Chat-Op": "restart" },
      }),
    );
    expect(restarted.status).toBe(200);
    expect(await restarted.json()).toMatchObject({
      state: "ready",
      lastError: null,
      plugins: [
        { name: "math", state: "ready" },
        { name: "garmin", state: "skipped", reason: "disabled" },
      ],
    });
    expect(await state.storage.get("chat.keep")).toBe("stay");
    expect(roomMock.dropRoomBrain).toHaveBeenCalledTimes(1);
    expect(roomMock.openRoomBrain).toHaveBeenCalledTimes(2);
    expect(roomMock.harness.announce).toHaveBeenCalledTimes(2);
  });

  it("clears agent.paused on restart so the harness can boot again", async () => {
    const { state, box } = room();
    await state.storage.put("slug", "kit");
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    await state.storage.put("agent.paused", true);
    const opensBefore = roomMock.openRoomBrain.mock.calls.length;
    const restarted = await box.fetch(
      new Request("https://agent/restart", {
        method: "POST",
        headers: { "X-Chat-Op": "restart" },
      }),
    );
    expect(restarted.status).toBe(200);
    expect(await state.storage.get("agent.paused")).toBeUndefined();
    expect(roomMock.openRoomBrain.mock.calls.length).toBeGreaterThan(opensBefore);
  });

  it("idle_reset stores the anchor without opening the harness", async () => {
    const { state, box } = room();
    const opensBefore = roomMock.openRoomBrain.mock.calls.length;
    const res = await box.fetch(
      new Request("https://agent/idle-reset", {
        method: "POST",
        headers: { "X-Chat-Op": "idle_reset" },
      }),
    );
    expect(res.status).toBe(204);
    expect(typeof (await state.storage.get("agent.idleAnchor"))).toBe("number");
    expect(roomMock.openRoomBrain.mock.calls.length).toBe(opensBefore);
    await state.storage.put("agent.paused", true);
    const cleared = await box.fetch(
      new Request("https://agent/idle-reset", {
        method: "POST",
        headers: { "X-Chat-Op": "idle_reset" },
      }),
    );
    expect(cleared.status).toBe(204);
    expect(await state.storage.get("agent.paused")).toBeUndefined();
  });

  it("pauses by dropping the harness and alarm without wiping storage", async () => {
    const { state, box } = room();
    await state.storage.put("chat.keep", "stay");
    state.storage.alarmAt = Date.now() + 60_000;
    const paused = await box.fetch(
      new Request("https://agent/pause", {
        method: "POST",
        headers: { "X-Chat-Op": "pause" },
      }),
    );
    expect(paused.status).toBe(204);
    expect(await state.storage.get("chat.keep")).toBe("stay");
    expect(state.storage.alarmAt).toBeNull();
    expect(roomMock.dropRoomBrain).toHaveBeenCalled();
    expect(await state.storage.get("agent.paused")).toBe(true);
    const opensAfterPause = roomMock.openRoomBrain.mock.calls.length;
    await box.fetch(new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }));
    expect(roomMock.openRoomBrain.mock.calls.length).toBe(opensAfterPause);
  });

  it("destroys by wiping storage and not reopening the harness", async () => {
    const { state, box } = room();
    await state.storage.put("chat.keep", "gone");
    state.storage.alarmAt = Date.now() + 60_000;
    const destroyed = await box.fetch(
      new Request("https://agent/destroy", {
        method: "POST",
        headers: { "X-Chat-Op": "destroy" },
      }),
    );
    expect(destroyed.status).toBe(204);
    expect(await state.storage.get("chat.keep")).toBeUndefined();
    expect(state.storage.alarmAt).toBeNull();
    expect(roomMock.dropRoomBrain).toHaveBeenCalled();
    const callsBefore = roomMock.openRoomBrain.mock.calls.length;
    await box.fetch(new Request("https://agent/status", { headers: { "X-Chat-Op": "status" } }));
    expect(roomMock.openRoomBrain.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("rebuilds the harness when grants, env, or persona change", async () => {
    const { state, box } = room();
    Object.assign(state.storage, { sql: sqlStorage() });
    const view = await box.fetch(
      new Request("https://agent/config", { headers: { "X-Chat-Op": "config" } }),
    );
    expect(await view.json()).toMatchObject({ mcp: "", persona: "" });

    const granted = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ mcp: '[[server]]\nname = "math"\n' }),
      }),
    );
    expect(await granted.json()).toMatchObject({ mcp: '[[server]]\nname = "math"\n' });
    expect(roomMock.dropRoomBrain).toHaveBeenCalledTimes(1);
    expect(roomMock.harness.announce).toHaveBeenCalledTimes(1);

    const revoked = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ mcp: "" }),
      }),
    );
    expect(await revoked.json()).toMatchObject({ mcp: "" });
    expect(roomMock.dropRoomBrain).toHaveBeenCalledTimes(2);
    expect(roomMock.harness.announce).toHaveBeenCalledTimes(2);

    await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ persona: "Be brief.", env: { LLM_MODEL: "mine" } }),
      }),
    );
    expect(roomMock.dropRoomBrain).toHaveBeenCalledTimes(3);
    expect(roomMock.openRoomBrain).toHaveBeenCalledTimes(3);
    expect(roomMock.harness.announce).toHaveBeenCalledTimes(3);
  });

  it("finishes oauth on the harness", async () => {
    const { state, box, phone } = room();
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    const user = "118212345678901234567";
    const mouth = phone(user);
    const other = phone("118212345678901234568");
    const ok = await box.fetch(
      new Request("https://agent/auth", {
        method: "POST",
        headers: { "X-Chat-Op": "auth", "content-type": "application/json" },
        body: JSON.stringify({
          plugin: "google",
          code: "abc",
          redirectUri: "https://g.test/api/auth/catch",
          userId: user,
        }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(roomMock.harness.authFinish).toHaveBeenCalledWith(
      "google",
      "https://g.test/api/auth/catch",
      "abc",
    );
    expect(
      mouth
        .frames()
        .some(
          (frame) =>
            frame.kind === "reply" && frame.user_id === user && frame.text === "google connected",
        ),
    ).toBe(true);
    expect(other.frames().some((frame) => frame.text === "google connected")).toBe(false);
  });

  it("returns the auth failure reason and hides a secret", async () => {
    const { state, box } = room();
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    const body = {
      plugin: "google",
      code: "abc",
      redirectUri: "https://g.test/api/auth/catch",
      userId: "118212345678901234567",
    };
    roomMock.harness.authFinish.mockRejectedValueOnce(
      new Error("OAuth token exchange: invalid_client"),
    );
    const shown = await box.fetch(
      new Request("https://agent/auth", {
        method: "POST",
        headers: { "X-Chat-Op": "auth", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(shown.status).toBe(502);
    expect(await shown.json()).toEqual({
      error: "auth_failed",
      message: "OAuth token exchange: invalid_client",
    });

    roomMock.harness.authFinish.mockRejectedValueOnce(new Error("bad client_secret=sekrit"));
    const hidden = await box.fetch(
      new Request("https://agent/auth", {
        method: "POST",
        headers: { "X-Chat-Op": "auth", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(hidden.status).toBe(502);
    expect(await hidden.json()).toEqual({ error: "auth_failed", message: "auth failed" });
  });

  it("starts a sealed catch redirect for native oauth plugins", async () => {
    const secret = "0123456789abcdef0123456789abcdef-more";
    const { state, box } = room({
      SESSION_SECRET: secret,
      PUBLIC_ORIGIN: "https://gantree.bldhosting.com",
    });
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());
    const garmin = await box.fetch(
      new Request("https://agent/auth/start", {
        method: "POST",
        headers: { "X-Chat-Op": "auth_start", "content-type": "application/json" },
        body: JSON.stringify({ plugin: "garmin", origin: "http://127.0.0.1:3000", slug: "kit" }),
      }),
    );
    expect(garmin.status).toBe(400);
    expect(roomMock.harness.authStart).not.toHaveBeenCalled();

    const missing = await box.fetch(
      new Request("https://agent/auth/start", {
        method: "POST",
        headers: { "X-Chat-Op": "auth_start", "content-type": "application/json" },
        body: JSON.stringify({ plugin: "google", origin: "http://127.0.0.1:3000", slug: "kit" }),
      }),
    );
    expect(missing.status).toBe(404);

    roomMock.harness.authStart.mockResolvedValue({ url: "https://accounts.example/start" });
    const ok = await box.fetch(
      new Request("https://agent/auth/start", {
        method: "POST",
        headers: { "X-Chat-Op": "auth_start", "content-type": "application/json" },
        body: JSON.stringify({ plugin: "strava", origin: "http://127.0.0.1:3000", slug: "kit" }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ url: "https://accounts.example/start" });
    const args = roomMock.harness.authStart.mock.calls.at(-1);
    expect(args?.[0]).toBe("strava");
    expect(args?.[1]).toBe("https://gantree.bldhosting.com/api/auth/catch");
    const stateArg: unknown = args?.[2];
    expect(typeof stateArg).toBe("string");
    if (typeof stateArg !== "string") {
      throw new Error("state");
    }
    expect(await openOAuthCatch(await sessionKey(secret), stateArg)).toEqual({
      slug: "kit",
      plugin: "strava",
    });

    const { box: dev } = room({ SESSION_SECRET: secret });
    roomMock.harness.authStart.mockClear();
    roomMock.harness.authStart.mockResolvedValue({ url: "https://accounts.example/dev" });
    const local = await dev.fetch(
      new Request("https://agent/auth/start", {
        method: "POST",
        headers: { "X-Chat-Op": "auth_start", "content-type": "application/json" },
        body: JSON.stringify({ plugin: "google", origin: "http://127.0.0.1:3000", slug: "kit" }),
      }),
    );
    expect(local.status).toBe(200);
    expect(roomMock.harness.authStart.mock.calls.at(-1)?.[1]).toBe(
      "http://127.0.0.1:3000/api/auth/catch",
    );
  });
});

function sqlStorage() {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      const head = query.trimStart().slice(0, 6).toUpperCase();
      const reads =
        head.startsWith("SELECT") ||
        head.startsWith("WITH") ||
        head.startsWith("PRAGMA") ||
        /\bRETURNING\b/i.test(query);
      if (reads) {
        const rows = stmt.all(...(params as []));
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const result = stmt.run(...(params as []));
      return { toArray: () => [], rowsWritten: Number(result.changes) };
    },
  };
}

describe("Agent self notes", () => {
  it("reads, stamps, and prunes the same SELF.md row", async () => {
    const { state, box } = room();
    Object.assign(state.storage, { sql: sqlStorage() });
    await state.storage.put(CONFIG_STORE_KEY, nativeConfig());

    const first = await box.fetch(
      new Request("https://agent/self", { headers: { "X-Chat-Op": "self_get" } }),
    );
    expect(first.status).toBe(200);
    const opened = await first.json<{ text: string; maxChars: number }>();
    expect(opened.maxChars).toBe(maxChars);
    expect(opened.text.startsWith("# SELF.md")).toBe(true);

    const put = await box.fetch(
      new Request("https://agent/self", {
        method: "PUT",
        headers: { "X-Chat-Op": "self_put", "content-type": "application/json" },
        body: JSON.stringify({ text: "- dry humor\n- calls them Boss" }),
      }),
    );
    expect(put.status).toBe(200);
    const saved = await put.json<{ text: string; maxChars: number }>();
    expect(saved.text).toContain("- dry humor");
    expect(saved.text).toContain("- calls them Boss");
    expect(saved.text.startsWith("# SELF.md")).toBe(true);
    expect(saved.maxChars).toBe(maxChars);

    const again = await box.fetch(
      new Request("https://agent/self", { headers: { "X-Chat-Op": "self_get" } }),
    );
    expect(await again.json()).toEqual(saved);

    const pruned = await box.fetch(
      new Request("https://agent/self", {
        method: "PUT",
        headers: { "X-Chat-Op": "self_put", "content-type": "application/json" },
        body: JSON.stringify({ text: saved.text.replace("- dry humor\n", "") }),
      }),
    );
    const next = await pruned.json<{ text: string }>();
    expect(next.text).not.toContain("dry humor");
    expect(next.text).toContain("- calls them Boss");
    expect(next.text).toContain("Who You Are Becoming");

    const log = await box.fetch(
      new Request("https://agent/log", { headers: { "X-Chat-Op": "log" } }),
    );
    const lines = (await log.json<{ lines: { message: string }[] }>()).lines;
    expect(lines.some((line) => line.message === "selfnote updated")).toBe(true);

    const empty = await box.fetch(
      new Request("https://agent/self", {
        method: "PUT",
        headers: { "X-Chat-Op": "self_put", "content-type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      }),
    );
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: "empty" });

    const bad = await box.fetch(
      new Request("https://agent/self", {
        method: "PUT",
        headers: { "X-Chat-Op": "self_put", "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "bad_self" });

    const method = await box.fetch(
      new Request("https://agent/self", {
        method: "POST",
        headers: { "X-Chat-Op": "self_put" },
      }),
    );
    expect(method.status).toBe(405);

    const clipped = await box.fetch(
      new Request("https://agent/self", {
        method: "PUT",
        headers: { "X-Chat-Op": "self_put", "content-type": "application/json" },
        body: JSON.stringify({ text: "y".repeat(maxChars * 2) }),
      }),
    );
    const clippedBody = await clipped.json<{ text: string }>();
    expect(new TextEncoder().encode(clippedBody.text).length).toBeLessThanOrEqual(maxChars);
    expect(clippedBody.text.startsWith("# SELF.md")).toBe(true);
  });
});

describe("Agent persona files", () => {
  it("imports the config persona once, then keeps the row", async () => {
    const { state, box } = room();
    Object.assign(state.storage, { sql: sqlStorage() });
    await state.storage.put(CONFIG_STORE_KEY, {
      env: {},
      mcp: "",
      persona: "Be brief.",
      runtime: "native",
      updatedAt: 1,
    });

    const first = await box.fetch(
      new Request("https://agent/persona", { headers: { "X-Chat-Op": "persona_get" } }),
    );
    expect(first.status).toBe(200);
    const opened = await first.json<{
      files: { name: string; text: string }[];
      maxChars: number;
    }>();
    expect(opened.maxChars).toBe(MAX_CHARS);
    expect(opened.files).toEqual([
      expect.objectContaining({ name: "PERSONA.md", text: "Be brief." }),
    ]);

    await state.storage.put(CONFIG_STORE_KEY, {
      env: {},
      mcp: "",
      persona: "replaced too late",
      runtime: "native",
      updatedAt: 2,
    });
    const again = await box.fetch(
      new Request("https://agent/persona", { headers: { "X-Chat-Op": "persona_get" } }),
    );
    const kept = await again.json<{ files: { name: string; text: string }[] }>();
    expect(kept.files.map((file) => file.text)).toEqual(["Be brief."]);

    const put = await box.fetch(
      new Request("https://agent/persona", {
        method: "PUT",
        headers: { "X-Chat-Op": "persona_put", "content-type": "application/json" },
        body: JSON.stringify({ name: "PERSONA.md", text: "Be sharp." }),
      }),
    );
    expect(put.status).toBe(200);
    const saved = await put.json<{ files: { name: string; text: string }[] }>();
    expect(saved.files).toEqual([
      expect.objectContaining({ name: "PERSONA.md", text: "Be sharp." }),
    ]);
    const config = await box.fetch(
      new Request("https://agent/config", { headers: { "X-Chat-Op": "config" } }),
    );
    expect(await config.json()).toMatchObject({ persona: "Be sharp." });

    const extra = await box.fetch(
      new Request("https://agent/persona", {
        method: "PUT",
        headers: { "X-Chat-Op": "persona_put", "content-type": "application/json" },
        body: JSON.stringify({ name: "SOUL.md", text: "legacy soul" }),
      }),
    );
    const both = await extra.json<{ files: { name: string }[] }>();
    expect(both.files.map((file) => file.name)).toEqual(["PERSONA.md", "SOUL.md"]);

    const dropped = await box.fetch(
      new Request("https://agent/persona", {
        method: "DELETE",
        headers: { "X-Chat-Op": "persona_delete", "content-type": "application/json" },
        body: JSON.stringify({ name: "SOUL.md" }),
      }),
    );
    const left = await dropped.json<{ files: { name: string }[] }>();
    expect(left.files.map((file) => file.name)).toEqual(["PERSONA.md"]);

    const bad = await box.fetch(
      new Request("https://agent/persona", {
        method: "PUT",
        headers: { "X-Chat-Op": "persona_put", "content-type": "application/json" },
        body: JSON.stringify({ name: "notes", text: "nope" }),
      }),
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "bad_persona" });

    const huge = await box.fetch(
      new Request("https://agent/persona", {
        method: "PUT",
        headers: { "X-Chat-Op": "persona_put", "content-type": "application/json" },
        body: JSON.stringify({ name: "PERSONA.md", text: "x".repeat(MAX_CHARS + 1) }),
      }),
    );
    expect(huge.status).toBe(400);
    expect(await huge.json()).toEqual({ error: "too_long" });

    roomMock.harness.announce.mockClear();
    const patched = await box.fetch(
      new Request("https://agent/config", {
        method: "PATCH",
        headers: { "X-Chat-Op": "config", "content-type": "application/json" },
        body: JSON.stringify({ persona: "from the old client" }),
      }),
    );
    expect(patched.status).toBe(200);
    const after = await box.fetch(
      new Request("https://agent/persona", { headers: { "X-Chat-Op": "persona_get" } }),
    );
    const files = await after.json<{ files: { name: string; text: string }[] }>();
    expect(files.files.find((file) => file.name === "PERSONA.md")?.text).toBe(
      "from the old client",
    );
    expect(roomMock.harness.announce).toHaveBeenCalled();
  });
});
