import type { ToolCallArguments, ToolCallProposal } from './tool-request.js';

export interface ProviderToolCallObservation {
  readonly version: 1;
  readonly kind: 'tool_call';
  readonly provider: 'openai-chat-completions';
  readonly providerToolCallId: string;
  readonly toolCall: ToolCallProposal;
  readonly argumentsDigest: string;
}

export type ModelTurn =
  | {
    readonly kind: 'tool_call';
    readonly toolName: string;
    readonly output: string;
  }
  | {
    readonly kind: 'final';
    readonly output: string;
  };

export type ProviderToolCallObservationTurn = {
  readonly kind: 'tool_call_observation';
  readonly observation: ProviderToolCallObservation;
};

export type ProviderModelTurn =
  | { readonly kind: 'final'; readonly output: string }
  | ProviderToolCallObservationTurn;

/**
 * Token usage as reported by the provider.
 *
 * Absent means the provider did not report it — never zero. A zero would make a
 * cost report confidently wrong, so the type distinguishes the two.
 */
export interface ProviderUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type StreamingModelTurn =
  | { readonly kind: 'final'; readonly output: string; readonly usage?: ProviderUsage }
  | { readonly kind: 'tool_calls'; readonly content: string; readonly calls: readonly ProviderToolCall[] }
  | ProviderToolCallObservationTurn;

export interface ModelAdapterInput {
  readonly taskId: string;
  readonly prompt: string;
  readonly turnIndex: number;
  readonly signal?: AbortSignal;
  readonly messages?: readonly ProviderMessage[];
  readonly tools?: readonly ProviderToolDefinition[];
  /** Any effort token the catalogue publishes for this model. */
  readonly reasoningEffort?: string;
}

export interface ProviderToolDefinition {
  readonly id: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export type ProviderMessage =
  | { readonly role: 'system'; readonly content: string }
  | {
    readonly role: 'user';
    readonly content: string;
    /**
     * Attachments for this turn.
     *
     * Additive and optional: every existing caller keeps producing the
     * text-only shape. Images become content parts on the wire; text documents
     * are inlined by the adapter, because no chat provider accepts a document
     * part and pretending otherwise would drop them silently.
     */
    readonly images?: readonly ProviderImage[];
    readonly documents?: readonly ProviderDocument[];
  }
  | { readonly role: 'assistant'; readonly content: string; readonly toolCalls?: readonly ProviderToolCall[] }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

export interface ProviderImage {
  readonly mediaType: string;
  /** A `data:` URL, already validated by the attachment layer. */
  readonly dataUrl: string;
}

export interface ProviderDocument {
  readonly name: string;
  readonly mediaType: string;
  /** UTF-8 text, already bounded by the attachment layer. */
  readonly text: string;
}

export interface ProviderToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: ToolCallArguments;
}

export interface ModelAdapter {
  nextTurn(input: ModelAdapterInput): Promise<ModelTurn>;
}

export interface StructuredModelAdapter {
  nextTurn(input: ModelAdapterInput): Promise<ProviderModelTurn>;
}
