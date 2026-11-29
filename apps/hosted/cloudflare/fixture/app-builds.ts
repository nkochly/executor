import { newWebSocketRpcSession } from "capnweb";
import type { Fetcher } from "@cloudflare/workers-types";

interface AppHost {
  compile(input: string): Promise<string>;
}

export default {
  async fetch(request: Request, env: { readonly APPS: Fetcher }): Promise<Response> {
    const upgraded = await env.APPS.fetch("http://apps.internal/rpc", {
      headers: { authorization: "Bearer service-binding", upgrade: "websocket" },
    });
    const socket = upgraded.webSocket;
    if (socket === null) return new Response(null, { status: 502 });
    socket.accept();
    const api = newWebSocketRpcSession<AppHost>(socket as unknown as WebSocket);
    try {
      return new Response(await api.compile(await request.text()), {
        headers: { "content-type": "application/json" },
      });
    } finally {
      api[Symbol.dispose]();
      socket.close(1000, "Complete");
    }
  },
};
