import { redirect } from "next/navigation";
import type { TableBackend } from "./backend";

/**
 * VIEW-ONLY LOGINS: every write to the store is checked here, so a "viewer" login can open every page but
 * can never save anything (whatever page or action it comes from). Reads are not touched.
 */
const WRITES = new Set(["commitQcIssue", "append", "upsert", "deleteRow", "deleteItemAndHistory"]);

export async function refuseIfViewOnly(): Promise<void> {
  // Imported lazily: authz → auth → store would otherwise be an import cycle.
  const { isViewOnlyRequest } = await import("../authz");
  if (await isViewOnlyRequest()) redirect("/?viewonly=1");
}

export function viewOnlyGuard<B extends TableBackend>(backend: B): B {
  return new Proxy(backend, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !WRITES.has(prop) || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        await refuseIfViewOnly();
        return value.apply(target, args);
      };
    },
  });
}
