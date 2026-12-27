import { test } from "node:test";
import assert from "node:assert/strict";

// SEC-02 (#49): the web client must not send anything but host.hello before the hello succeeds, because the host
// closes a pre-auth WebSocket (1008) on any other frame. A fake WebSocket lets the test control the hello's timing.

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  sent: any[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.all.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  reply(id: string, result: unknown) {
    const ev = new Event("message") as Event & { data: string };
    ev.data = JSON.stringify({ kind: "res", id, ok: true, result });
    this.dispatchEvent(ev);
  }
}

const g = globalThis as any;
g.window ??= globalThis;
g.WebSocket = FakeWebSocket;

const { WsTransportClient } = await import("../apps/web/src/transport/client.ts");

const tick = () => new Promise(resolve => setImmediate(resolve));

test("a listener that throws is in the console, and the others are called; a message that is not JSON is too", async t => {
  const error = t.mock.method(console, "error", () => {});
  FakeWebSocket.all = [];
  const client = new WsTransportClient({ wsUrl: "ws://127.0.0.1:1/rpc", token: "t", clientKind: "desktop" });
  t.after(() => client.close());
  const heard: string[] = [];
  const broken = () => {
    throw new Error("listener");
  };
  client.onStatus(broken);
  client.onStatus(state => heard.push(state));
  client.onEvent(broken);
  client.onEvent(ev => heard.push(ev.topic));
  const connected = client.connect();
  const [ws] = FakeWebSocket.all;
  ws.open();
  await tick();
  ws.reply(ws.sent[0].id, { protocolVersion: 1 });
  await connected;
  const receive = (data: string) => ws.dispatchEvent(Object.assign(new Event("message"), { data }));
  receive(JSON.stringify({ kind: "evt", streamId: "s", topic: "host.inbox", payload: {} }));
  receive("{secret");
  assert.deepEqual(heard, ["connecting", "connected", "host.inbox"]);
  const lines = error.mock.calls.map(({ arguments: args }) => (args as unknown[]).join(" "));
  assert.deepEqual(lines, [
    "A listener for the connection failed: Error: listener",
    "A listener for the connection failed: Error: listener",
    "A listener for host.inbox failed: Error: listener",
    "A message of the host is not JSON",
  ]);
});

test("requests other than host.hello are refused until host.hello succeeds, and again after a close", async () => {
  FakeWebSocket.all = [];
  const client = new WsTransportClient({ wsUrl: "ws://127.0.0.1:1/rpc", token: "t", clientKind: "desktop" });
  const connected = client.connect();
  const ws = FakeWebSocket.all[0];
  ws.open();
  await tick();

  // The socket is open, but the hello is still in flight.
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].method, "host.hello");
  assert.equal(client.isAuthenticated(), false);
  await assert.rejects(client.request("host.projects.list"), (err: any) => {
    assert.equal(err.failure.code, "TRANSPORT_ERROR");
    assert.match(err.message, /not authenticated/);
    return true;
  });
  await assert.rejects(client.request("host.hello" as never, { token: "t" } as never), /not authenticated/);
  assert.equal(ws.sent.length, 1, "nothing but the hello reached the wire");

  ws.reply(ws.sent[0].id, { protocolVersion: 1 });
  await connected;
  assert.equal(client.isAuthenticated(), true);
  const listed = client.request("host.projects.list");
  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[1].method, "host.projects.list");
  ws.reply(ws.sent[1].id, []);
  assert.deepEqual(await listed, []);

  // A close drops authentication; the reconnect's socket starts unauthenticated again.
  ws.close();
  assert.equal(client.isAuthenticated(), false);
  await new Promise(resolve => setTimeout(resolve, 300)); // reconnect delay is 250 ms
  const ws2 = FakeWebSocket.all[1];
  assert.ok(ws2, "reconnected");
  ws2.open();
  await tick();
  await assert.rejects(client.request("host.projects.list"), /not authenticated/);
  assert.deepEqual(
    ws2.sent.map(f => f.method),
    ["host.hello"],
  );
  ws2.reply(ws2.sent[0].id, { protocolVersion: 1 });
  await tick();
  assert.equal(client.isAuthenticated(), true);
  client.close();
  assert.equal(client.isAuthenticated(), false);
});
