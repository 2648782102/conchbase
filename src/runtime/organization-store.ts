import {
  ORGANIZATION_CONTRACT_VERSION,
  OrganizationConflictError,
  OrganizationValidationError,
  applyOrganizationAction,
  createOrganization,
  parseOrganizationAction,
  type OrganizationAction,
  type OrganizationEvent,
  type OrganizationSnapshot,
} from './organization-contract.js';

export interface OrganizationStore {
  initialize(conversationId: string): OrganizationSnapshot;
  get(): OrganizationSnapshot;
  apply(input: unknown): OrganizationSnapshot;
  events(limit?: number): readonly OrganizationEvent[];
  recordIntentText?(intentId: string, text: string): void;
  intentTexts?(): ReadonlyMap<string, string>;
  recordReportText?(reportId: string, text: string): void;
  reportTexts?(): ReadonlyMap<string, string>;
  /**
   * The words a worker asked a person in.
   *
   * A request carries only a digest of its question. The reader deciding how to
   * answer needs the sentence itself, so it is retained beside the record the
   * same way a report body is.
   */
  recordAttentionText?(attentionId: string, text: string): void;
  attentionTexts?(): ReadonlyMap<string, string>;
  /**
   * The answer a person gave to a request.
   *
   * The ledger records only that a decision was made. The worker being re-run
   * needs the sentence itself, or it asks the same question again.
   */
  recordAttentionAnswer?(attentionId: string, text: string): void;
  attentionAnswers?(): ReadonlyMap<string, string>;
  /**
   * A project-level close-out summary, written once at convergence. Distinct
   * from worker report text: it describes the whole project, not one task.
   */
  recordProjectSummary?(projectId: string, document: string): void;
  projectSummaries?(): ReadonlyMap<string, string>;
}

export function parseOrganizationLimit(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new OrganizationValidationError('Event limit must be an integer from 1 to 1000.');
  }
  return value;
}

export class InMemoryOrganizationStore implements OrganizationStore {
  private snapshot: OrganizationSnapshot | undefined;
  private readonly reportBodies = new Map<string, string>();
  private readonly attentionBodies = new Map<string, string>();
  private readonly attentionReplies = new Map<string, string>();
  private readonly projectSummaryBodies = new Map<string, string>();

  constructor(conversationId = 'primary_conversation') {
    this.snapshot = createOrganization(conversationId);
  }

  initialize(conversationId: string): OrganizationSnapshot {
    const candidate = conversationId.trim();
    if (candidate.length === 0 || candidate.length > 240) {
      throw new OrganizationValidationError('Conversation id must be a bounded non-empty string.');
    }
    this.snapshot = createOrganization(candidate);
    return this.snapshot;
  }

  get(): OrganizationSnapshot {
    if (!this.snapshot) throw new OrganizationConflictError('Organization store is not initialized.');
    return this.snapshot;
  }

  apply(input: unknown): OrganizationSnapshot {
    const parsed: OrganizationAction = parseOrganizationAction(input);
    this.snapshot = applyOrganizationAction(this.get(), parsed);
    return this.snapshot;
  }

  events(limit?: number): readonly OrganizationEvent[] {
    const events = this.get().events;
    const bounded = parseOrganizationLimit(limit);
    return Object.freeze(events.slice(-bounded));
  }

  // Parity with the SQLite store: callers such as the convergence sweeper read
  // report bodies through this optional interface. Omitting it silently turned
  // every summary into "body not retained" in tests.
  recordReportText(reportId: string, text: string): void {
    this.reportBodies.set(reportId, text);
  }

  reportTexts(): ReadonlyMap<string, string> {
    return new Map(this.reportBodies);
  }

  recordAttentionText(attentionId: string, text: string): void {
    this.attentionBodies.set(attentionId, text);
  }

  attentionTexts(): ReadonlyMap<string, string> {
    return new Map(this.attentionBodies);
  }

  recordAttentionAnswer(attentionId: string, text: string): void {
    this.attentionReplies.set(attentionId, text);
  }

  attentionAnswers(): ReadonlyMap<string, string> {
    return new Map(this.attentionReplies);
  }

  recordProjectSummary(projectId: string, document: string): void {
    this.projectSummaryBodies.set(projectId, document);
  }

  projectSummaries(): ReadonlyMap<string, string> {
    return new Map(this.projectSummaryBodies);
  }
}

export const ORGANIZATION_STORE_CONTRACT_VERSION = ORGANIZATION_CONTRACT_VERSION;
