import { array, record } from "../protocol.ts";
import type { WireObject } from "../protocol.ts";

/** Pi 1.8 sends deltas without cumulative snapshots. message_end is always authoritative. */
export class PartialMessage {
  #message?: WireObject;
  #blocks: WireObject[] = [];
  #arguments = new Map<number, string>();

  receive(frame: WireObject): WireObject | undefined {
    if (frame.type === "message_start" || frame.type === "message_end") {
      const message = record(frame.message);
      if (message.role !== "assistant") return frame;
      this.#message = frame.type === "message_start" ? message : undefined;
      this.#blocks = this.#message ? array(message.content).map(record) : [];
      this.#arguments.clear();
      return this.#message ? { ...frame, streaming: true } : frame;
    }
    if (frame.type !== "message_update" || frame.message) return frame;
    const event = record(frame.assistantMessageEvent);
    const index = event.contentIndex;
    if (!this.#message || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 4096) return;
    const block = this.#blocks[index];
    if (event.type === "toolcall_start") {
      this.#blocks[index] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
      this.#arguments.set(index, "");
    } else if (event.type === "toolcall_delta") {
      if (!block || typeof event.delta !== "string") return;
      const json = (this.#arguments.get(index) ?? "") + event.delta;
      this.#arguments.set(index, json);
      if (!event.delta.includes("}")) return;
      try { this.#blocks[index] = { ...block, arguments: JSON.parse(json) }; } catch { return; }
    } else if (event.type === "toolcall_end") {
      this.#blocks[index] = record(event.toolCall);
      this.#arguments.delete(index);
    } else {
      const match = /^(text|thinking)_(start|delta|end)$/u.exec(String(event.type));
      if (!match) return;
      const [, key, action] = match;
      const previous = typeof block?.[key] === "string" ? block[key] : "";
      const text = action === "start" ? "" : action === "end" ? event.content :
        typeof event.delta === "string" ? previous + event.delta : undefined;
      if (typeof text !== "string") return;
      this.#blocks[index] = { type: key, [key]: text };
    }
    return { ...frame, message: { ...this.#message, content: [...this.#blocks], usage: frame.usage } };
  }
}
