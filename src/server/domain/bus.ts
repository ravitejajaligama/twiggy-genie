import { EventEmitter } from "node:events";

/** In-process pub/sub that feeds the per-user SSE stream. One server instance only; see ARCHITECTURE.md. */
export type UserEvent =
  | { type: "cart" }
  | { type: "order"; order_id: string; status: string; restaurant: string };

const emitter = new EventEmitter().setMaxListeners(0);
export const publish = (userId: string, event: UserEvent) => emitter.emit(userId, event);
export function subscribe(userId: string, listener: (event: UserEvent) => void): () => void {
  emitter.on(userId, listener);
  return () => emitter.off(userId, listener);
}
