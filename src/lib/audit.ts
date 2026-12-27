import type { Request } from "express";
import type { Db } from "../db/pool.js";

/** Notes who changed what in the admin panel. */
export const audit = (
  tx: Db,
  req: Request,
  action: string,
  entity: string,
  entityId: string | null,
  details: Record<string, unknown> = {},
) =>
  tx.rows("INSERT INTO audit_logs (actor_id, action, entity, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6)", [
    req.signedIn?.id ?? null,
    action,
    entity,
    entityId,
    JSON.stringify(details),
    req.ip ?? null,
  ]);
