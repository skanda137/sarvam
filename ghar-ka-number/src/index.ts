import type { Ledger } from "./ledger.ts";
import type { Room } from "./room.ts";
import type { SarvamEnv } from "./sarvam.ts";

export { Ledger } from "./ledger.ts";
export { Room } from "./room.ts";

export type Env = SarvamEnv & {
  ROOMS: DurableObjectNamespace<Room>;
  LEDGER: DurableObjectNamespace<Ledger>;
  CALL_INTERVAL_MS: string;
};

const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ";

function newCode(): string {
  // 23 letters, so bytes from 230 up are dropped to keep the choice even.
  let code = "";
  while (code.length < 6) {
    const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
    if (byte < 230) code += CODE_LETTERS[byte % 23];
  }
  return code;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/proof" && request.method === "GET") {
      return Response.json(await env.LEDGER.getByName("all").totals());
    }

    if (pathname === "/api/rooms" && request.method === "POST") {
      const code = newCode();
      return env.ROOMS.getByName(code).fetch(new Request(`https://room/create?code=${code}`, request));
    }

    const match = pathname.match(/^\/api\/rooms\/([A-Z]{6})(\/.*)$/);
    if (match) {
      return env.ROOMS.getByName(match[1]!).fetch(new Request(`https://room${match[2]}`, request));
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
