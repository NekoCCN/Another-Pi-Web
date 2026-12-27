import { record } from "../../src/protocol.ts";

/** Only loopback. Records method/path, never codes, challenges or tokens. */
export function authorizationFixture() {
  const requests: string[] = [];
  let origin = "", alternative = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(request.method + " " + url.pathname);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: origin + "/mcp", authorization_servers: [origin] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({ issuer: origin, authorization_endpoint: (alternative || origin) + "/authorize",
          token_endpoint: origin + "/token", registration_endpoint: origin + "/register",
          response_types_supported: ["code"], token_endpoint_auth_methods_supported: ["none"],
          grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"] });
      }
      if (url.pathname === "/register") return Response.json({ ...record(await request.json()), client_id: "pi-loopback" });
      if (url.pathname === "/authorize") {
        const callback = new URL(url.searchParams.get("redirect_uri")!);
        if (callback.hostname !== "127.0.0.1" || callback.pathname !== "/callback") return new Response(null, { status: 400 });
        callback.searchParams.set("state", url.searchParams.get("state")!);
        callback.searchParams.set("code", "temporary-loopback-code");
        return Response.redirect(callback.href, 302);
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        if (form.get("code") !== "temporary-loopback-code") return new Response(null, { status: 400 });
        return Response.json({ access_token: "loopback-only-access", refresh_token: "loopback-only-refresh", token_type: "Bearer", expires_in: 3600 });
      }
      if (url.pathname !== "/mcp" || request.method !== "POST") return new Response(null, { status: 405 });
      if (request.headers.get("authorization") !== "Bearer loopback-only-access") {
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"' } });
      }
      const { id, method, params } = record(await request.json());
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === "initialize" ? { protocolVersion: record(params).protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "local-auth", version: "1" } } : { tools: [] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  origin = server.url.origin;
  return { origin, url: origin + "/mcp", requests, useOtherOrigin: (next: string) => { alternative = next; },
    stop: () => server.stop(true) };
}
