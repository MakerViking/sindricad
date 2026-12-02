// i18n-ignore-file command names, wire values and provider ids, never UI text
/**
 * The webview's side of the in-app assistant (Labs): typed wrappers over the
 * Rust commands (src-tauri/src/assistant) and the event stream.
 *
 * The loop, the HTTP and the key live in Rust. The webview can WRITE a key and
 * ask WHETHER one is stored; nothing here can read one back. The panel never
 * talks to a provider: the webview's CSP stays local-only.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Sessions } from "../agent/session";

/** The action layer's name for the assistant (Rust assistant::CLIENT). */
export const ASSISTANT_CLIENT = "Assistant";

/** A new conversation is a new agent session (plan 5.1): the user's "Allow
 *  for this session" ends, and nothing the assistant made before counts as its
 *  own any more (the per-session created-id sets in agent/session.ts). */
export function endAssistantSession(sessions: Sessions): void {
  const s = sessions.active(Infinity).find((x) => x.client === ASSISTANT_CLIENT);
  if (!s) return;
  s.grant = false;
  s.params.clear();
  s.features.clear();
}

export type WireFormat = "anthropic" | "openaiChat" | "openaiResponses";

export interface Provider {
  format: WireFormat;
  baseUrl: string;
  model: string;
  effort: "low" | "medium" | "high" | null;
}

export interface Settings {
  enabled: boolean;
  provider: Provider | null;
  maxToolCalls: number;
  maxUsd: number;
  maxOutputTokens: number;
  consentedHosts: string[];
  keyFile: boolean;
}

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type Pricing =
  | { kind: "listed"; price: Price; date: string }
  | { kind: "local" }
  | { kind: "unknown" };

export interface View {
  settings: Settings;
  host: string | null;
  local: boolean;
  official: boolean;
  consented: boolean;
  pricing: Pricing | null;
  busy: boolean;
  /** SINDRI_AGENT=off on this machine: the assistant cannot touch the document. */
  agentDisabled: boolean;
}

export interface KeyStatus {
  stored: boolean;
  storage: "keychain" | "file";
}

/** The words of the native consent dialog (Rust adds the host). */
export interface ConsentPrompt {
  title: string;
  body: string;
  allow: string;
  cancel: string;
}

/** What a refused command answers (Rust CmdError). */
export interface CmdError {
  code: string;
  message: string;
}

export function asCmdError(e: unknown): CmdError {
  if (e && typeof e === "object" && "code" in e) return e as CmdError;
  return { code: "internal", message: e instanceof Error ? e.message : String(e) };
}

export type AssistantEvent = { conversationId: string } & (
  | { kind: "text"; delta: string }
  | { kind: "request"; n: number }
  | { kind: "toolStart"; callId: string; name: string; label: string | null }
  | { kind: "toolEnd"; callId: string; ok: boolean; code: string | null }
  | { kind: "approval"; callId: string; approvalId: string }
  | { kind: "approvalCancel"; approvalId: string }
  | {
      kind: "usage";
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      costUsd: number | null;
      spentUsd: number;
      costKnown: boolean;
      model: string | null;
    }
  | { kind: "retrying"; code: string; afterMs: number }
  | { kind: "error"; code: string; message: string }
  | { kind: "done"; stop: string; category: string | null; detail: string | null }
);

/** Where the panel reaches Rust. Tests pass a fake. */
export interface AssistantApi {
  get(): Promise<View>;
  set(settings: Settings): Promise<View>;
  /** Withdraw consent, or ask for it: Rust then shows a NATIVE dialog with
   *  these (translated) words and the host, and only its Allow grants. */
  consent(host: string, granted: boolean, prompt?: ConsentPrompt): Promise<View>;
  keySet(key: string): Promise<KeyStatus>;
  keyClear(): Promise<KeyStatus>;
  keyStatus(): Promise<KeyStatus>;
  keyStorage(file: boolean): Promise<View>;
  newConversation(): Promise<string>;
  send(conversationId: string, text: string | null, generation: number): Promise<void>;
  cancel(): Promise<void>;
  noteUndone(): Promise<void>;
  /** Whether agents may edit documents right now (agent_ipc's toggle). */
  writesOn(): Promise<boolean>;
  listen(fn: (e: AssistantEvent) => void): Promise<UnlistenFn>;
}

export const tauriAssistantApi: AssistantApi = {
  get: () => invoke<View>("assistant_settings_get"),
  set: (settings) => invoke<View>("assistant_settings_set", { settings }),
  consent: (host, granted, prompt) => invoke<View>("assistant_consent", { host, granted, prompt: prompt ?? null }),
  keySet: (key) => invoke<KeyStatus>("assistant_key_set", { key }),
  keyClear: () => invoke<KeyStatus>("assistant_key_clear"),
  keyStatus: () => invoke<KeyStatus>("assistant_key_status"),
  keyStorage: (file) => invoke<View>("assistant_key_storage", { file }),
  newConversation: () => invoke<string>("assistant_new"),
  send: (conversationId, text, generation) => invoke<void>("assistant_send", { conversationId, text, generation }),
  cancel: () => invoke<void>("assistant_cancel"),
  noteUndone: () => invoke<void>("assistant_note_undone"),
  writesOn: async () => (await invoke<boolean>("agent_writes_get")) === true,
  listen: (fn) => listen<AssistantEvent>("assistant://event", (ev) => fn(ev.payload)),
};

/** Provider presets: a wire format and where it lives. The model is never
 *  filled in (decision 9: the user picks one). */
export interface Preset {
  id: string;
  format: WireFormat;
  baseUrl: string;
  /** Model ids offered as suggestions in the model box (never preselected). */
  suggest: string[];
}

export const PRESETS: Preset[] = [
  { id: "anthropic", format: "anthropic", baseUrl: "https://api.anthropic.com", suggest: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"] },
  { id: "openai", format: "openaiResponses", baseUrl: "https://api.openai.com/v1", suggest: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"] },
  { id: "openaiChat", format: "openaiChat", baseUrl: "https://api.openai.com/v1", suggest: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"] },
  { id: "openrouter", format: "openaiChat", baseUrl: "https://openrouter.ai/api/v1", suggest: [] },
  { id: "ollama", format: "openaiChat", baseUrl: "http://localhost:11434/v1", suggest: [] },
  { id: "lmstudio", format: "openaiChat", baseUrl: "http://localhost:1234/v1", suggest: [] },
  { id: "llamacpp", format: "openaiChat", baseUrl: "http://localhost:8080/v1", suggest: [] },
  { id: "customChat", format: "openaiChat", baseUrl: "", suggest: [] },
  { id: "customResponses", format: "openaiResponses", baseUrl: "", suggest: [] },
];

/** The preset a stored provider came from, or the matching custom one. */
export function presetOf(p: Provider | null): Preset {
  if (!p) return PRESETS[0]!;
  return (
    PRESETS.find((x) => x.format === p.format && x.baseUrl === p.baseUrl) ??
    PRESETS.find((x) => x.id === (p.format === "openaiResponses" ? "customResponses" : p.format === "anthropic" ? "anthropic" : "customChat"))!
  );
}
