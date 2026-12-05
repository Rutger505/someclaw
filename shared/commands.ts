// Slash commands: handled without an LLM call, so they skip the rate-limit queue.

/** First word as ZeroClaw reads it: `@bot` suffix dropped, any case. */
function parse(text: string) {
  const words = text.trim().split(/\s+/);
  return { cmd: words[0]!.split("@")[0]!.toLowerCase(), bare: words.length === 1 };
}

// ZeroClaw's channel runtime (orchestrator parse_runtime_command + is_stop_command, v0.9.0). `/goal` isn't here: it
// admits work that runs turns, so it waits like a prompt.
const ANY_CHANNEL = new Set(["/new", "/stop", "/thinking"]);
const MODEL_SWITCH = new Set(["/model", "/models", "/config"]);
const MODEL_SWITCH_CHANNELS = new Set(["telegram", "discord", "matrix", "slack", "wecom_ws", "whatsapp"]);

/** A command ZeroClaw handles itself in channel `channel` (e.g. `whatsapp.default`), not a prompt. */
export function channelCommand(channel: string, text: string): boolean {
  const { cmd, bare } = parse(text);
  if (cmd === "/clear") return bare; // `/clear <x>` is a prompt there
  if (ANY_CHANNEL.has(cmd)) return true;
  return MODEL_SWITCH.has(cmd) && MODEL_SWITCH_CHANNELS.has(channel.split(".")[0]!);
}

/** Gateway conversations: /ws/chat has no commands (the official dashboard handles them client-side). Bare `/new` and
 * `/clear` open a new conversation, like the dashboard: nothing sent, nothing deleted. */
export function webCommand(text: string): "new" | null {
  const { cmd, bare } = parse(text);
  return bare && (cmd === "/new" || cmd === "/clear") ? "new" : null;
}
