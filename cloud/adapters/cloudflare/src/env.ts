// The Worker's bindings (spec section 3). Secrets (PEPPER, COOKIE_KEY, OWNER_BOOTSTRAP_HASH, OWNER_RESET,
// TURNSTILE_SECRET) are set by the installer; nothing here is a default for them.

import type { WorkerEnv } from "./ports.ts";
import type { Team } from "./team.ts";
import type { Room } from "./room.ts";

/** The bindings. TEAM and ROOM are typed by their classes, so routes can use their methods beyond the ports. */
export interface Env extends Omit<WorkerEnv, "TEAM" | "ROOM"> {
  TEAM: DurableObjectNamespace<Team>;
  ROOM: DurableObjectNamespace<Room>;
}

/** The Team is one object for the whole Cloud. */
export const teamOf = (env: Env) => env.TEAM.getByName("team");
/** A Cloud file's room: one per file id. */
export const roomOf = (env: Env, file: string) => env.ROOM.getByName(file);
/** A comments-only document's room (/v1/docs): kept apart from file rooms by its name. */
export const docRoomOf = (env: Env, doc: string) => env.ROOM.getByName("doc:" + doc);
