/** #189 keyed cache-prefix lane (test/smoke/cpx-cache-prefix.smoke.test.ts, OMR_CPX_REAL_PROVIDER=1): a TEST-ONLY native OpenCode v2
 * plugin, never shipped. The host loads it through a generated wrapper directory (`package.json` + `server.mjs` importing THIS file by
 * file URL and calling {@link keyedPlugin} with a literal config; see `writeKeyedPlugin` in cpx-keyed.ts), so two instances with
 * different roles can run in one host without sharing `process.env`. Only `node:` imports: the host's runtime resolves nothing else here.
 *
 * Roles
 *  - `pre` (loaded BEFORE the router): on a request whose LAST message is a user message containing a rule's `marker`, applies that
 *    rule's induction to `event.messages` (a new array; host messages and parts are never mutated) and records what it did.
 *  - `post` (loaded AFTER the router, before the harness probe): records the shape the router produced (which parts carry a `cache`
 *    hint, provider-executed parts, the `<router-state>` tail). The host's own automatic cache placement runs later, at compile
 *    time, so this is the router's hint alone; the wire request (the CPX front's capture) shows the host's final markers.
 *
 * Inductions (the shapes real 2.4.2 flows never produced keyless, findings 1.2-r3-a / 1.2-r3-b)
 *  - `blank-assistant`: appends `{ role: "assistant", content: [{ type: "text", text: " " }] }`. The router's hint target is then a
 *    message with no non-blank text, tool-result or media part: it sets NO hint and only appends its tail (1.2-r3-a). The host drops
 *    the blank message when it lowers the request, so the wire shows where the host puts its own marker when the router set none.
 *  - `server-last`: drops every message after the last assistant message that holds a provider-executed `tool-result` (an Anthropic
 *    server tool result, e.g. web_search) and removes that message's text parts, so its last qualifying part is the provider-executed
 *    result (1.2-r3-b): the router's hint lands there, and the wire shows what the host does with it.
 */
import { appendFileSync } from "node:fs";

export type KeyedInduction = "blank-assistant" | "server-last";
export interface KeyedRule { readonly marker: string; readonly mode: KeyedInduction }
export interface KeyedPluginConfig {
  readonly id: string;
  readonly role: "pre" | "post";
  /** JSONL log, one object per line (`{ t, kind, sessionID, n, ... }`); write errors are swallowed (never cost the request). */
  readonly out: string;
  /** `pre` only. The first rule whose marker is in the last user message applies; the others are not consulted. */
  readonly rules?: readonly KeyedRule[];
}
type Rec = Record<string, unknown>;
export interface PartShape { readonly type: string; readonly cache: boolean; readonly providerExecuted?: true; readonly name?: string }
export interface MessageShape { readonly role: string; readonly tail: boolean; readonly parts: readonly PartShape[] }
export interface Induced { readonly messages: unknown[] | undefined; readonly record: Rec }

const TAIL_OPEN = "<router-state>";
const isRec = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const partsOf = (message: unknown): Rec[] => (isRec(message) && Array.isArray(message.content) ? message.content.filter(isRec) : []);
const textOf = (message: unknown): string => partsOf(message).flatMap(p => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
/** A prototype-preserving copy with another `content` (the host's message classes keep their prototype, as the router's own copies do). */
function withContent<M>(message: M, content: unknown[]): M {
  return Object.assign(Object.create(Object.getPrototypeOf(message) as object | null) as object, message, { content }) as M;
}

/** The router's `<router-state>` tail: a user message whose text starts with the tag. */
export function isTail(message: unknown): boolean {
  return isRec(message) && message.role === "user" && textOf(message).trimStart().startsWith(TAIL_OPEN);
}

/** Per message: role, tail or not, and per part its type, whether it carries a `cache` hint, provider-executed flag and tool name. */
export function shapeOf(messages: readonly unknown[]): MessageShape[] {
  return messages.map(m => ({
    role: isRec(m) && typeof m.role === "string" ? m.role : "?",
    tail: isTail(m),
    parts: partsOf(m).map(p => ({
      type: typeof p.type === "string" ? p.type : "?",
      cache: p.cache !== undefined && p.cache !== null,
      ...(p.providerExecuted === true ? { providerExecuted: true as const } : {}),
      ...(typeof p.name === "string" ? { name: p.name } : {}),
    })),
  }));
}

/** Applies `mode` when the last message is a user message containing `marker`; `messages: undefined` means "leave the request alone". Pure. */
export function induce(messages: readonly unknown[], mode: KeyedInduction, marker: string): Induced {
  const last = messages[messages.length - 1];
  if (!isRec(last) || last.role !== "user" || !textOf(last).includes(marker)) return { messages: undefined, record: { applied: false, reason: "no-marker" } };
  if (mode === "blank-assistant") {
    return { messages: [...messages, { role: "assistant", content: [{ type: "text", text: " " }] }], record: { applied: true, mode, appendedAt: messages.length } };
  }
  let at = -1;
  for (let i = messages.length - 1; i >= 0 && at < 0; i--) {
    const m = messages[i];
    if (isRec(m) && m.role === "assistant" && partsOf(m).some(p => p.type === "tool-result" && p.providerExecuted === true)) at = i;
  }
  if (at < 0) return { messages: undefined, record: { applied: false, mode, reason: "no assistant message with a provider-executed tool-result" } };
  const source = messages[at]!;
  const content = (source as Rec).content as unknown[];
  const kept = content.filter(p => !(isRec(p) && p.type === "text"));
  return {
    messages: [...messages.slice(0, at), withContent(source, kept)],
    record: { applied: true, mode, assistantAt: at, droppedAfter: messages.length - 1 - at, removedTextParts: content.length - kept.length },
  };
}

interface ContextEvent { sessionID?: unknown; agent?: unknown; messages?: unknown }
interface PluginContext { session: { hook(name: "context", fn: (event: ContextEvent) => void | Promise<void>): Promise<unknown> } }

/** The plugin object (`{ id, setup }`) for one role; see the module comment. */
export function keyedPlugin(config: KeyedPluginConfig): { id: string; setup(ctx: PluginContext): Promise<void> } {
  const log = (record: Rec): void => { try { appendFileSync(config.out, `${JSON.stringify({ t: Date.now(), ...record })}\n`); } catch { /* never cost the request */ } };
  const steps = new Map<string, number>();
  return {
    id: config.id,
    async setup(ctx) {
      log({ kind: "started", id: config.id, role: config.role });
      await ctx.session.hook("context", event => {
        try {
          const sessionID = String(event.sessionID);
          const n = (steps.get(sessionID) ?? 0) + 1;
          steps.set(sessionID, n);
          const messages = Array.isArray(event.messages) ? (event.messages as unknown[]) : [];
          const agent = typeof event.agent === "string" ? event.agent : undefined;
          if (config.role === "post") { log({ kind: "router-output", sessionID, n, agent, shape: shapeOf(messages) }); return; }
          for (const rule of config.rules ?? []) {
            const result = induce(messages, rule.mode, rule.marker);
            if (result.record.reason === "no-marker") continue;
            if (result.messages !== undefined) event.messages = result.messages;
            log({ kind: "induction", sessionID, n, agent, marker: rule.marker, ...result.record, before: shapeOf(messages), after: result.messages === undefined ? undefined : shapeOf(result.messages) });
            return;
          }
        } catch (error) {
          log({ kind: "plugin-error", error: String(error) });
        }
      });
    },
  };
}
