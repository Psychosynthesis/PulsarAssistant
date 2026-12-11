export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ChatToolCall[];
      reasoning_content?: string | null;
      responses_reasoning_items?: ResponsesReasoningItem[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type ResponsesReasoningItem = {
  type: "reasoning";
  id: string;
  summary: unknown[];
  encrypted_content: string;
};

export type ChatTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
};

export type ChatToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type ChatRequest = {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  tool_choice?: "auto" | "none";
  reasoningEffort?: "none" | "low" | "medium" | "high";
  // When true, the Responses transport adds the server-side web_search tool.
  webSearch?: boolean;
};

export type WebSearchSource = {
  title: string;
  url: string;
};

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "sources"; sources: WebSearchSource[] }
  | { type: "responses_reasoning"; items: ResponsesReasoningItem[] }
  | { type: "tool_calls"; calls: ChatToolCall[] }
  | { type: "done"; finishReason: string };

export type OpenAiResponseUsage = {
  requestBytes: number;
  responseBytes: number;
  inputTokens?: number;
  outputTokens?: number;
};

export type OpenAiClientOptions = {
  baseUrl: string;
  apiKey: string;
  // When true, POST with `stream: true` and parse SSE. The API does not have
  // to support this yet; keep false until it does. The event iterator is the
  // same either way so callers do not branch on transport.
  stream?: boolean;
  fetch?: typeof fetch;
  // When true (or when the resolver returns true), include_reasoning: true is
  // added to the POST body. Some providers only stream model thoughts when
  // explicitly asked to.
  includeReasoning?: boolean | (() => boolean);
  // When true (or when the resolver returns true), stream_options: { include_usage: true }
  // is added to streaming Chat Completions requests so providers return token usage.
  includeUsage?: boolean | (() => boolean);
  onNetworkStatus?: NetworkStatusListener;
};

export type OpenAiResponsesClientOptions = {
  baseUrl: string;
  apiKey: string;
  stream?: boolean;
  fetch?: typeof fetch;
  includeReasoning?: boolean | (() => boolean);
  onNetworkStatus?: NetworkStatusListener;
};

/**
 * Transport contract shared by the Chat Completions and Responses transports,
 * so the agent loop stays transport-agnostic.
 */
export type ChatClient = {
  complete(
    request: ChatRequest,
    signal: AbortSignal,
    options?: { onResponse?: (usage: OpenAiResponseUsage) => void },
  ): AsyncIterable<ChatEvent>;
};

export type OpenAiModelInfo = {
  id: string;
  description?: string;
  contextLength?: number;
};

export type FetchOpenAiModelsOptions = {
  baseUrl: string;
  apiKey: string;
  modelsUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
};

type ChatCompletionChoice = {
  finish_reason?: string | null;
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
    thought?: string | null;
    thinking?: string | null;
    reasoning?: string | null;
    tool_calls?: ChatToolCall[];
  };
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    thought?: string | null;
    thinking?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      type?: "function";
      function?: { name?: string; arguments?: string };
    }>;
  };
};

type ChatCompletionResponse = {
  choices?: ChatCompletionChoice[];
  usage?: unknown;
  error?: { message?: string };
};

type ModelsResponse = {
  data?: unknown;
  error?: { message?: string };
};

function extractTokenUsage(usage: unknown): {
  inputTokens?: number;
  outputTokens?: number;
} {
  if (!usage || typeof usage !== "object") return {};
  const u = usage as Record<string, unknown>;
  const rawIn = u.prompt_tokens ?? u.input_tokens;
  const rawOut = u.completion_tokens ?? u.output_tokens;
  const inputTokens =
    typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn >= 0
      ? rawIn
      : undefined;
  const outputTokens =
    typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut >= 0
      ? rawOut
      : undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function extractReasoning(obj: Record<string, unknown> | undefined): {
  reasoningText: string | null;
  consumeContent: boolean;
} {
  if (!obj || typeof obj !== "object") {
    return { reasoningText: null, consumeContent: false };
  }

  const candidateKeys = [
    "reasoning_content",
    "reasoning",
    "reasoning_text",
    "reasoningText",
    "thoughts",
    "thinking",
    "thinking_process",
    "reasoningContent",
    "thought_content",
    "thoughtContent",
  ];
  for (const key of candidateKeys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return { reasoningText: val, consumeContent: false };
    }
    if (val && typeof val === "object") {
      const textVal =
        (val as { text?: unknown; content?: unknown }).text ??
        (val as { text?: unknown; content?: unknown }).content;
      if (typeof textVal === "string" && textVal.length > 0) {
        return { reasoningText: textVal, consumeContent: false };
      }
    }
  }

  if (typeof obj.thought === "string" && obj.thought.length > 0) {
    return { reasoningText: obj.thought, consumeContent: false };
  }
  if (obj.thought && typeof obj.thought === "object") {
    const textVal =
      (obj.thought as { text?: unknown; content?: unknown }).text ??
      (obj.thought as { text?: unknown; content?: unknown }).content;
    if (typeof textVal === "string" && textVal.length > 0) {
      return { reasoningText: textVal, consumeContent: false };
    }
  }
  if (obj.thought === true) {
    const thoughtText =
      typeof obj.content === "string"
        ? obj.content
        : typeof obj.text === "string"
          ? obj.text
          : null;
    return { reasoningText: thoughtText, consumeContent: true };
  }

  if (Array.isArray(obj.parts)) {
    const thoughtParts: string[] = [];
    for (const part of obj.parts) {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (typeof p.thought === "string") {
          thoughtParts.push(p.thought);
        } else if (p.thought === true) {
          if (typeof p.text === "string") thoughtParts.push(p.text);
          else if (typeof p.content === "string") thoughtParts.push(p.content);
        }
      }
    }
    if (thoughtParts.length > 0) {
      return { reasoningText: thoughtParts.join(""), consumeContent: false };
    }
  }

  return { reasoningText: null, consumeContent: false };
}

class StreamingTagFilter {
  private inTag = false;
  private buffer = "";

  process(chunk: string): Array<{ type: "thought" | "text"; text: string }> {
    const results: Array<{ type: "thought" | "text"; text: string }> = [];
    this.buffer += chunk;

    while (this.buffer.length > 0) {
      if (!this.inTag) {
        const match = this.buffer.match(/<(think|thought|thinking|reasoning)>/i);
        if (match && match.index !== undefined) {
          const textBefore = this.buffer.slice(0, match.index);
          if (textBefore.length > 0) {
            results.push({ type: "text", text: textBefore });
          }
          this.inTag = true;
          this.buffer = this.buffer.slice(match.index + match[0].length);
        } else {
          const partialMatch = this.buffer.match(/<[a-z]{0,9}$/i);
          if (partialMatch && partialMatch.index !== undefined) {
            const safeText = this.buffer.slice(0, partialMatch.index);
            if (safeText.length > 0) {
              results.push({ type: "text", text: safeText });
            }
            this.buffer = this.buffer.slice(partialMatch.index);
            break;
          } else {
            results.push({ type: "text", text: this.buffer });
            this.buffer = "";
          }
        }
      } else {
        const match = this.buffer.match(/<\/(think|thought|thinking|reasoning)>/i);
        if (match && match.index !== undefined) {
          const thoughtBefore = this.buffer.slice(0, match.index);
          if (thoughtBefore.length > 0) {
            results.push({ type: "thought", text: thoughtBefore });
          }
          this.inTag = false;
          this.buffer = this.buffer.slice(match.index + match[0].length);
        } else {
          const partialMatch = this.buffer.match(/<\/[a-z]{0,9}$/i);
          if (partialMatch && partialMatch.index !== undefined) {
            const safeThought = this.buffer.slice(0, partialMatch.index);
            if (safeThought.length > 0) {
              results.push({ type: "thought", text: safeThought });
            }
            this.buffer = this.buffer.slice(partialMatch.index);
            break;
          } else {
            results.push({ type: "thought", text: this.buffer });
            this.buffer = "";
          }
        }
      }
    }
    return results;
  }

  flush(): Array<{ type: "thought" | "text"; text: string }> {
    const results: Array<{ type: "thought" | "text"; text: string }> = [];
    if (this.buffer.length > 0) {
      results.push({
        type: this.inTag ? "thought" : "text",
        text: this.buffer,
      });
      this.buffer = "";
    }
    return results;
  }
}

function boundFetch(
  ...args: Parameters<typeof fetch>
): Promise<Response> {
  // Window.fetch must keep `this === window`. Storing `fetch` and calling it
  // later is an Illegal invocation in Pulsar's renderer.
  return globalThis.fetch(...args);
}

export type NetworkStatus = "connecting" | "reconnecting" | "connected";
export type NetworkStatusListener = (
  status: NetworkStatus,
  attempt?: number,
) => void;

const NETWORK_RETRY_MAX = 3;
const NETWORK_RETRY_BACKOFF_MS = [500, 1500, 4500];

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || error.message === "Aborted";
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retries the underlying fetch on network errors only (fetch rejects only on
 * network/abort, never on HTTP status). Aborts and HTTP errors pass through
 * untouched. Up to NETWORK_RETRY_MAX retries run with a growing backoff, and
 * the listener is notified so the UI can show Connect / Reconnect state.
 */
function withNetworkRetry(
  fetchImpl: typeof fetch,
  onStatus?: NetworkStatusListener,
): typeof fetch {
  return async (input, init) => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= NETWORK_RETRY_MAX; attempt += 1) {
      if (attempt === 0) {
        onStatus?.("connecting");
      } else {
        onStatus?.("reconnecting", attempt);
        const backoff =
          NETWORK_RETRY_BACKOFF_MS[attempt - 1] ??
          NETWORK_RETRY_BACKOFF_MS[NETWORK_RETRY_BACKOFF_MS.length - 1];
        await sleep(backoff);
      }
      try {
        const response = await fetchImpl(input, init);
        onStatus?.("connected");
        return response;
      } catch (error) {
        lastError = error;
        if (isAbortError(error, init?.signal)) {
          throw error;
        }
      }
    }
    throw lastError;
  };
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function completionsUrl(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/chat/completions`;
}

function responsesUrl(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/responses`;
}

/**
 * True only for the official OpenAI API. Third-party gateways (OpenRouter,
 * DeepSeek, Groq, local engines) keep their own provider behaviour even when
 * they serve OpenAI-named models, so provider-specific request flags must not
 * be derived from the model id alone.
 */
function isOpenAiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

/**
 * Conservative detection of OpenAI reasoning model families (o1/o3/o4 and
 * gpt-5 lines), used only for the Chat Completions stop-gap below. It never
 * selects the transport: transport is an explicit agent setting.
 */
function isOpenAiReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  return (
    /(^|[-/.])o\d/.test(normalized) ||
    /(^|[-/.])gpt-[5-9]/.test(normalized) ||
    normalized.includes("reasoning")
  );
}

export function formatApiErrorMessage(status: number, rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return `API error ${status}`;
  }
  let formattedDetails: string | null = null;
  try {
    const json = JSON.parse(trimmed);
    formattedDetails = JSON.stringify(json, null, 2);
  } catch {
    const stripped = trimmed.replace(/<[^>]*>/g, "").trim();
    if (stripped) {
      formattedDetails = stripped;
    }
  }

  if (formattedDetails) {
    return `API error ${status}\n\n${formattedDetails}`;
  }
  return `API error ${status}`;
}

export class OpenAiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "OpenAiHttpError";
  }
}

export class OpenAiModelsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "OpenAiModelsError";
  }
}

export class OpenAiChatClient {
  private fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAiClientOptions) {
    this.fetchImpl = withNetworkRetry(
      options.fetch ?? boundFetch,
      options.onNetworkStatus,
    );
  }

  async *complete(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void } = {},
  ): AsyncIterable<ChatEvent> {
    if (this.options.stream) {
      yield* this.completeStream(request, signal, options);
    } else {
      yield* this.completeOnce(request, signal, options);
    }
  }

  private async *completeOnce(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void },
  ): AsyncIterable<ChatEvent> {
    const { response, requestBytes } = await this.post(request, false, signal);
    const text = await response.text();
    const responseBytes = utf8ByteLength(text);
    if (!response.ok) {
      options.onResponse?.({ requestBytes, responseBytes });
      throw new OpenAiHttpError(
        formatApiErrorMessage(response.status, text),
        response.status,
        text,
      );
    }
    let parsed: ChatCompletionResponse;
    try {
      parsed = JSON.parse(text) as ChatCompletionResponse;
    } catch {
      options.onResponse?.({ requestBytes, responseBytes });
      throw new OpenAiHttpError(
        `API returned non-JSON (${response.status})`,
        response.status,
        text,
      );
    }
    options.onResponse?.({
      requestBytes,
      responseBytes,
      ...extractTokenUsage(parsed.usage),
    });
    const choice = parsed.choices?.[0];
    const message = choice?.message;
    const reasoningInfo = extractReasoning(
      message as Record<string, unknown> | undefined,
    );
    let reasoning = reasoningInfo.reasoningText;
    let content = reasoningInfo.consumeContent
      ? ""
      : (message?.content ?? "");

    const inlineThinkRegex = /<(think|thought|thinking|reasoning)>([\s\S]*?)<\/\1>/gi;
    const tagThoughts: string[] = [];
    content = content
      .replace(inlineThinkRegex, (_: string, _tag: string, match: string) => {
        tagThoughts.push(match);
        return "";
      })
      // Removing a tag can leave behind stray blank lines (the tag was often
      // the only thing on its line). Collapse runs of 3+ newlines into a single
      // blank line and strip the leading/trailing whitespace.
      .replace(/[ \t]*\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
      .trim();

    if (tagThoughts.length > 0) {
      const combinedTagThought = tagThoughts.join("\n");
      reasoning = reasoning
        ? `${reasoning}\n${combinedTagThought}`
        : combinedTagThought;
    }

    if (reasoning) {
      yield { type: "thought", text: reasoning };
    }
    if (content) yield { type: "text", text: content };
    if (message?.tool_calls && message.tool_calls.length > 0) {
      yield { type: "tool_calls", calls: message.tool_calls };
    }
    yield { type: "done", finishReason: choice?.finish_reason || "stop" };
  }

  private async *completeStream(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void },
  ): AsyncIterable<ChatEvent> {
    const { response, requestBytes } = await this.post(request, true, signal);
    if (!response.ok) {
      const body = await response.text();
      options.onResponse?.({
        requestBytes,
        responseBytes: utf8ByteLength(body),
      });
      throw new OpenAiHttpError(
        formatApiErrorMessage(response.status, body),
        response.status,
        body,
      );
    }
    if (!response.body) {
      throw new Error("API stream response had no body.");
    }
    const pending = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let finishReason = "stop";
    // Some gateways send the terminal choice chunk with `finish_reason` but
    // never emit `data: [DONE]` and keep the connection open. `finish_reason`
    // is the protocol's own end-of-generation signal, so stop on it instead of
    // waiting for `[DONE]` and hanging forever.
    const includeUsage = this.resolveIncludeUsage();
    let finishSeen = false;
    let usageSeen = false;
    let finishDeadline: number | null = null;
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    let receivedBytes = 0;
    const tagFilter = new StreamingTagFilter();
    for await (const payload of readSseData(
      response.body,
      signal,
      (bytes) => {
        receivedBytes += bytes;
      },
      () => finishSeen && (!includeUsage || usageSeen),
      () => finishDeadline,
    )) {
      if (payload === "[DONE]") break;
      let parsed: ChatCompletionResponse;
      try {
        parsed = JSON.parse(payload) as ChatCompletionResponse;
      } catch {
        continue;
      }
      if (parsed.usage) {
        const extracted = extractTokenUsage(parsed.usage);
        if (
          extracted.inputTokens !== undefined ||
          extracted.outputTokens !== undefined
        ) {
          usage = { ...usage, ...extracted };
          usageSeen = true;
        }
      }
      const choice = parsed.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta as Record<string, unknown> | undefined;
      const deltaFinishReason = (delta as { finish_reason?: string } | undefined)
        ?.finish_reason;
      const choiceFinishReason = choice.finish_reason ?? deltaFinishReason;
      if (choiceFinishReason) finishReason = choiceFinishReason;
      const deltaReasoning = extractReasoning(delta);
      const reasoningInfo = deltaReasoning.reasoningText
        ? deltaReasoning
        : extractReasoning(choice as Record<string, unknown>);
      if (reasoningInfo.reasoningText) {
        yield { type: "thought", text: reasoningInfo.reasoningText };
      }
      if (!reasoningInfo.consumeContent && typeof delta?.content === "string") {
        for (const item of tagFilter.process(delta.content)) {
          yield item;
        }
      }
      for (const part of (delta?.tool_calls as any[]) ?? []) {
        const index = part.index ?? 0;
        const current = pending.get(index) ?? {
          id: "",
          name: "",
          arguments: "",
        };
        if (part.id) current.id = part.id;
        if (part.function?.name) current.name += part.function.name;
        if (part.function?.arguments) current.arguments += part.function.arguments;
        pending.set(index, current);
      }
      if (choiceFinishReason) {
        finishSeen = true;
        if (includeUsage && !usageSeen && finishDeadline === null) {
          finishDeadline = Date.now() + 500;
        }
      }
    }
    for (const item of tagFilter.flush()) {
      yield item;
    }
    if (pending.size > 0) {
      const calls: ChatToolCall[] = [...pending.values()].map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
      yield { type: "tool_calls", calls };
    }
    options.onResponse?.({
      requestBytes,
      responseBytes: receivedBytes,
      ...usage,
    });
    yield { type: "done", finishReason };
  }

  private resolveIncludeUsage(): boolean {
    const value = this.options.includeUsage;
    if (typeof value === "function") return value();
    return value === true;
  }

  private resolveIncludeReasoning(): boolean {
    const value = this.options.includeReasoning;
    if (typeof value === "function") {
      if (!value()) return false;
    } else if (value !== true) {
      return false;
    }
    // `include_reasoning` is a provider-specific flag (Gemini/DeepSeek-style
    // endpoints); the official OpenAI API rejects it as an unknown parameter.
    return !isOpenAiBaseUrl(this.options.baseUrl);
  }

  private resolveReasoningEffort(request: ChatRequest): string | undefined {
    if (request.reasoningEffort) return request.reasoningEffort;
    // Stop-gap for OpenAI reasoning models on Chat Completions: the API
    // applies reasoning_effort "medium" by default, which is incompatible with
    // function tools. Send "none" so tools keep working; full reasoning support
    // requires the Responses transport (agent apiFormat: "responses").
    if (
      isOpenAiBaseUrl(this.options.baseUrl) &&
      (request.tools?.length ?? 0) > 0 &&
      isOpenAiReasoningModel(request.model)
    ) {
      return "none";
    }
    return undefined;
  }

  private async post(
    request: ChatRequest,
    stream: boolean,
    signal: AbortSignal,
  ): Promise<{ response: Response; requestBytes: number }> {
    const url = completionsUrl(this.options.baseUrl);
    const includeReasoning = this.resolveIncludeReasoning();
    const includeUsage = this.resolveIncludeUsage();
    const reasoningEffort = this.resolveReasoningEffort(request);
    const body = JSON.stringify({
      model: request.model,
      messages: request.messages.map((message) => {
        if (message.role !== "assistant" || !message.responses_reasoning_items) return message;
        const { responses_reasoning_items: _items, ...chatMessage } = message;
        return chatMessage;
      }),
      ...(request.tools?.length ? { tools: request.tools } : {}),
      ...(request.tool_choice ? { tool_choice: request.tool_choice } : {}),
      stream,
      ...(stream && includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...(includeReasoning ? { include_reasoning: true } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    });
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body,
      signal,
    });
    return { response, requestBytes: utf8ByteLength(body) };
  }
}

type ResponsesInputItem =
  | {
      role: "system" | "user";
      content: Array<{ type: "input_text"; text: string }>;
    }
  | {
      role: "assistant";
      content: Array<{ type: "output_text"; text: string }>;
    }
  | ResponsesReasoningItem
  | {
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
    }
  | {
      type: "function_call_output";
      call_id: string;
      output: string;
    };

type ResponsesTool =
  | {
      type: "function";
      name: string;
      description?: string;
      parameters: Record<string, unknown>;
    }
  | { type: "web_search" };

type ResponsesBody = {
  status?: string;
  output?: unknown[];
  error?: { message?: string };
};

function toResponsesInput(messages: ChatMessage[]): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "user") {
      items.push({
        role: message.role,
        content: [{ type: "input_text", text: message.content }],
      });
    } else if (message.role === "assistant") {
      if (message.tool_calls?.length) {
        items.push(...(message.responses_reasoning_items ?? []));
      }
      const content = message.content ?? "";
      if (content.trim().length > 0) {
        items.push({
          role: "assistant",
          content: [{ type: "output_text", text: content }],
        });
      }
      for (const call of message.tool_calls ?? []) {
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
    } else if (message.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content,
      });
    }
  }
  return items;
}

function toResponsesTools(
  tools?: ChatTool[],
  webSearch = false,
): ResponsesTool[] | undefined {
  const items: ResponsesTool[] = (tools ?? []).map((tool) => ({
    type: "function",
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));
  if (webSearch) {
    items.push({ type: "web_search" });
  }
  return items.length > 0 ? items : undefined;
}

function toReasoningItem(record: Record<string, unknown>): ResponsesReasoningItem | null {
  if (record.type !== "reasoning" || typeof record.id !== "string" || !Array.isArray(record.summary) || typeof record.encrypted_content !== "string") {
    return null;
  }
  return {
    type: "reasoning",
    id: record.id,
    summary: record.summary,
    encrypted_content: record.encrypted_content,
  };
}

function extractWebSearchSources(
  record: Record<string, unknown>,
): WebSearchSource[] {
  const results = record.results;
  if (!Array.isArray(results)) return [];
  const sources: WebSearchSource[] = [];
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const title = typeof r.title === "string" ? r.title : "";
    const url =
      typeof r.url === "string"
        ? r.url
        : typeof r.link === "string"
          ? r.link
          : "";
    if (url || title) {
      sources.push({ title: title || url, url });
    }
  }
  return sources;
}

/**
 * OpenAI Responses API transport. Emits the same `ChatEvent` stream contract
 * as the Chat Completions transport, so the agent loop only differs in how
 * history and tool calls are encoded for the wire.
 */
export class OpenAiResponsesClient implements ChatClient {
  private fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAiResponsesClientOptions) {
    this.fetchImpl = withNetworkRetry(
      options.fetch ?? boundFetch,
      options.onNetworkStatus,
    );
  }

  async *complete(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void } = {},
  ): AsyncIterable<ChatEvent> {
    if (this.options.stream) {
      yield* this.completeStream(request, signal, options);
    } else {
      yield* this.completeOnce(request, signal, options);
    }
  }

  private async *completeOnce(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void },
  ): AsyncIterable<ChatEvent> {
    const { response, requestBytes } = await this.post(request, false, signal);
    const text = await response.text();
    const responseBytes = utf8ByteLength(text);
    if (!response.ok) {
      options.onResponse?.({ requestBytes, responseBytes });
      throw new OpenAiHttpError(
        formatApiErrorMessage(response.status, text),
        response.status,
        text,
      );
    }
    let parsed: ResponsesBody;
    try {
      parsed = JSON.parse(text) as ResponsesBody;
    } catch {
      options.onResponse?.({ requestBytes, responseBytes });
      throw new OpenAiHttpError(
        `API returned non-JSON (${response.status})`,
        response.status,
        text,
      );
    }
    options.onResponse?.({
      requestBytes,
      responseBytes,
      ...extractTokenUsage((parsed as Record<string, unknown>).usage),
    });
    if (parsed.error?.message) {
      throw new OpenAiHttpError(parsed.error.message, response.status, text);
    }

    const output = Array.isArray(parsed.output) ? parsed.output : [];
    const thoughts: string[] = [];
    const reasoningItems: ResponsesReasoningItem[] = [];
    const textParts: string[] = [];
    const calls: ChatToolCall[] = [];
    const sources: WebSearchSource[] = [];

    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (record.type === "reasoning") {
        const reasoningItem = toReasoningItem(record);
        if (reasoningItem) reasoningItems.push(reasoningItem);
        const summary = record.summary;
        if (Array.isArray(summary)) {
          for (const part of summary) {
            const p = part as Record<string, unknown>;
            if (p?.type === "summary_text" && typeof p.text === "string") {
              thoughts.push(p.text);
            }
          }
        }
      } else if (record.type === "message" && record.role === "assistant") {
        const content = record.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            const p = part as Record<string, unknown>;
            if (p?.type === "output_text" && typeof p.text === "string") {
              textParts.push(p.text);
            }
          }
        }
      } else if (record.type === "function_call") {
        const callId =
          typeof record.call_id === "string" ? record.call_id : "";
        const name = typeof record.name === "string" ? record.name : "";
        const argumentsText =
          typeof record.arguments === "string" ? record.arguments : "{}";
        calls.push({
          id: callId,
          type: "function",
          function: { name, arguments: argumentsText },
        });
      } else if (record.type === "web_search_call") {
        sources.push(...extractWebSearchSources(record));
      }
    }

    if (thoughts.length > 0) {
      yield { type: "thought", text: thoughts.join("\n") };
    }
    const assistantText = textParts.join("");
    if (assistantText) {
      yield { type: "text", text: assistantText };
    }
    if (sources.length > 0) {
      yield { type: "sources", sources };
    }
    if (calls.length > 0) {
      if (reasoningItems.length > 0) {
        yield { type: "responses_reasoning", items: reasoningItems };
      }
      yield { type: "tool_calls", calls };
    }
    yield { type: "done", finishReason: "stop" };
  }

  private async *completeStream(
    request: ChatRequest,
    signal: AbortSignal,
    options: { onResponse?: (usage: OpenAiResponseUsage) => void },
  ): AsyncIterable<ChatEvent> {
    const { response, requestBytes } = await this.post(request, true, signal);
    if (!response.ok) {
      const body = await response.text();
      options.onResponse?.({
        requestBytes,
        responseBytes: utf8ByteLength(body),
      });
      throw new OpenAiHttpError(
        formatApiErrorMessage(response.status, body),
        response.status,
        body,
      );
    }
    if (!response.body) {
      throw new Error("API stream response had no body.");
    }

    let receivedBytes = 0;
    let finished = false;
    let usage: { inputTokens?: number; outputTokens?: number } = {};
    const calls: ChatToolCall[] = [];
    const sources: WebSearchSource[] = [];
    const reasoningItems: ResponsesReasoningItem[] = [];
    const pendingCalls = new Map<string, { callId: string; name: string; arguments: string }>();

    for await (const payload of readSseData(
      response.body,
      signal,
      (bytes) => {
        receivedBytes += bytes;
      },
      () => finished,
    )) {
      if (payload === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.usage) {
        usage = { ...usage, ...extractTokenUsage(parsed.usage) };
      }
      const respObj = parsed.response;
      if (
        respObj &&
        typeof respObj === "object" &&
        (respObj as Record<string, unknown>).usage
      ) {
        usage = {
          ...usage,
          ...extractTokenUsage((respObj as Record<string, unknown>).usage),
        };
      }
      const type = typeof parsed.type === "string" ? parsed.type : "";

      if (type === "response.output_text.delta") {
        const delta = this.eventDelta(parsed);
        if (delta) yield { type: "text", text: delta };
      } else if (type === "response.reasoning_summary_text.delta") {
        const delta = this.eventDelta(parsed);
        if (delta) yield { type: "thought", text: delta };
      } else if (type === "response.function_call_arguments.delta") {
        const itemId = this.eventItemId(parsed);
        const delta = this.eventDelta(parsed);
        const current = pendingCalls.get(itemId) ?? { callId: "", name: "", arguments: "" };
        current.arguments += delta;
        pendingCalls.set(itemId, current);
      } else if (type === "response.output_item.added") {
        const item = parsed.item;
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          if (record.type === "function_call") {
            const itemId = typeof record.id === "string" ? record.id : "";
            const name = typeof record.name === "string" ? record.name : "";
            const callId = typeof record.call_id === "string" ? record.call_id : "";
            pendingCalls.set(itemId, { callId, name, arguments: "" });
          }
        }
      } else if (type === "response.output_item.done") {
        const item = parsed.item;
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          if (record.type === "function_call") {
            const itemId = typeof record.id === "string" ? record.id : "";
            const name = typeof record.name === "string" ? record.name : "";
            const args = typeof record.arguments === "string" ? record.arguments : "";
            const pending = pendingCalls.get(itemId);
            pendingCalls.delete(itemId);
            const callId = typeof record.call_id === "string" ? record.call_id : pending?.callId;
            if (!callId) throw new Error("Responses API function call is missing call_id.");
            calls.push({
              id: callId,
              type: "function",
              function: {
                name: name || pending?.name || "",
                arguments: args.length > 0 ? args : (pending?.arguments ?? ""),
              },
            });
          } else if (record.type === "web_search_call") {
            sources.push(...extractWebSearchSources(record));
          } else if (record.type === "reasoning") {
            const reasoningItem = toReasoningItem(record);
            if (reasoningItem) reasoningItems.push(reasoningItem);
          }
        }
      } else if (type === "response.completed") {
        finished = true;
      } else if (type === "response.failed" || type === "error") {
        throw new OpenAiHttpError(
          OpenAiResponsesClient.streamError(parsed),
          response.status,
          JSON.stringify(parsed),
        );
      }
    }

    for (const call of pendingCalls.values()) {
      if (call.name) {
        if (!call.callId) throw new Error("Responses API function call is missing call_id.");
        calls.push({
          id: call.callId,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        });
      }
    }

    options.onResponse?.({
      requestBytes,
      responseBytes: receivedBytes,
      ...usage,
    });
    if (sources.length > 0) yield { type: "sources", sources };
    if (calls.length > 0) {
      if (reasoningItems.length > 0) {
        yield { type: "responses_reasoning", items: reasoningItems };
      }
      yield { type: "tool_calls", calls };
    }
    yield { type: "done", finishReason: "stop" };
  }

  private eventDelta(parsed: Record<string, unknown>): string {
    return typeof parsed.delta === "string" ? parsed.delta : "";
  }

  private eventItemId(parsed: Record<string, unknown>): string {
    return typeof parsed.item_id === "string" ? parsed.item_id : "";
  }

  private static streamError(parsed: Record<string, unknown>): string {
    const error = parsed.error;
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
    const message = typeof parsed.message === "string" ? parsed.message : "";
    return message || "Responses API stream failed.";
  }

  private resolveIncludeReasoning(): boolean {
    const value = this.options.includeReasoning;
    if (typeof value === "function") return value();
    return value === true;
  }

  private resolveReasoning(request: ChatRequest): {
    effort?: "none" | "low" | "medium" | "high";
    summary: "auto" | "none";
  } | undefined {
    // `reasoning` is only meaningful for reasoning models; sending it to a
    // non-reasoning model is rejected by the API.
    if (!isOpenAiReasoningModel(request.model)) return undefined;
    return {
      ...(request.reasoningEffort ? { effort: request.reasoningEffort } : {}),
      summary: this.resolveIncludeReasoning() ? "auto" : "none",
    };
  }

  private async post(
    request: ChatRequest,
    stream: boolean,
    signal: AbortSignal,
  ): Promise<{ response: Response; requestBytes: number }> {
    const tools = toResponsesTools(request.tools, request.webSearch === true);
    const reasoning = this.resolveReasoning(request);
    const body = JSON.stringify({
      model: request.model,
      input: toResponsesInput(request.messages),
      ...(tools ? { tools } : {}),
      ...(reasoning ? { reasoning } : {}),
      include: ["reasoning.encrypted_content"],
      stream,
    });
    const response = await this.fetchImpl(responsesUrl(this.options.baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.options.apiKey}`,
      },
      body,
      signal,
    });
    return { response, requestBytes: utf8ByteLength(body) };
  }
}

export async function fetchOpenAiModels(
  options: FetchOpenAiModelsOptions,
): Promise<OpenAiModelInfo[]> {
  const fetchImpl = options.fetch ?? boundFetch;
  const url = trimSlash(
    options.modelsUrl ?? `${trimSlash(options.baseUrl)}/models`,
  );
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
    },
    signal: options.signal,
  });
  const text = await response.text();

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpenAiModelsError(
      `Model list returned non-JSON (${response.status})`,
      response.status,
      text,
    );
  }
  const object: ModelsResponse =
    parsed && typeof parsed === "object"
      ? (parsed as ModelsResponse)
      : {};
  if (!response.ok) {
    throw new OpenAiModelsError(
      object.error?.message || `Model list error ${response.status}`,
      response.status,
      text,
    );
  }

  const rawData = Array.isArray(object.data) ? object.data : [];
  const models: OpenAiModelInfo[] = [];
  for (const item of rawData) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const description =
      typeof item.description === "string" && item.description.trim() !== ""
        ? item.description.trim()
        : undefined;
    const rawCtx =
      item.context_length ??
      item.max_model_len ??
      item.max_context_length ??
      item.context_window;
    const contextLength =
      typeof rawCtx === "number" && Number.isFinite(rawCtx) && rawCtx > 1024
        ? rawCtx
        : undefined;
    models.push({
      id,
      ...(description ? { description } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
    });
  }
  if (models.length === 0) {
    throw new OpenAiModelsError("Model list is empty.", response.status, text);
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

async function* readSseData(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onBytes?: (bytes: number) => void,
  stop?: () => boolean,
  deadline?: () => number | null,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // reader.read() does not observe `signal` on its own, so cancelling the
  // reader is what actually unblocks a hung read when the caller aborts.
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  const onAbort = () => cancel();
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    outer: while (true) {
      if (signal.aborted || stop?.()) break;
      const dl = deadline?.();
      let readResult: ReadableStreamReadResult<Uint8Array>;
      if (dl !== null && dl !== undefined) {
        const remaining = dl - Date.now();
        if (remaining <= 0) {
          cancel();
          break;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timed = await Promise.race([
          reader.read().then((r) => ({ kind: "read" as const, r })),
          new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (timed.kind === "timeout") {
          cancel();
          break;
        }
        readResult = timed.r;
      } else {
        readResult = await reader.read();
      }
      const { done, value } = readResult;
      if (signal.aborted) break;
      if (done) break;
      onBytes?.(value.byteLength);
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let separator: number;
      while ((separator = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = sseData(raw);
        if (data === null) continue;
        yield data;
        if (signal.aborted || stop?.()) {
          break outer;
        }
      }
    }
    if (!signal.aborted && !stop?.()) {
      const trailing = sseData(buffer);
      if (trailing !== null) yield trailing;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function sseData(chunk: string): string | null {
  const lines = chunk.split("\n");
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}
