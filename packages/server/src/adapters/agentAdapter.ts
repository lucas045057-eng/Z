import type {
  Agent, AgentRun, Attachment, ConversationTurn, EvidenceBundle, PermissionMode,
} from '@z/shared';

export interface DocumentExcerpt {
  name: string;
  text: string;
  note?: string;
}

export interface ResolvedSkill {
  id: string;
  slug: string;
  name: string;
  content: string;
  truncated?: boolean;
}

export interface AdapterRunContext {
  agent: Agent;
  run: AgentRun;
  prompt: string;
  /** localSourcePath is resolved against the upload root for this invocation. */
  attachments: Attachment[];
  /** Local excerpts are transient. Never put them on the stored turn or run. */
  documents?: DocumentExcerpt[];
  skills?: ResolvedSkill[];
  permissionMode: PermissionMode;
  mcp?: { url: string; token: string };
  /** Earlier turns only, excluding the current prompt. */
  turns: ConversationTurn[];
  signal: AbortSignal;
  onLog: (chunk: string) => void;
  onStep: (step: string) => void;
  requestApproval?: (plan: NonNullable<AdapterRunResult['needsApproval']>, signal: AbortSignal) =>
    Promise<'approved' | 'rejected'>;
  onSessionRef?: (sessionRef: string) => void;
  /** Release a new session reservation if the CLI never initialized it. */
  onSessionDiscarded?: (sessionRef: string) => void;
}

export interface AdapterRunResult {
  replyText: string;
  sessionRef?: string | null;
  evidence?: EvidenceBundle;
  needsApproval?: { title: string; planSummary: string; proposedActions: string[] };
  meta?: Record<string, unknown>;
}

export interface IsolatedRunRequest {
  agent: Pick<Agent, 'id' | 'displayName' | 'adapterType' | 'adapterConfig'>;
  prompt: string;
  /** Omitted modes retain the strict, read-only policy for isolated callers. */
  permissionMode?: PermissionMode;
  /** Caller-selected workspace or temporary directory. Never remove it in an adapter. */
  cwd: string;
  signal: AbortSignal;
}

export interface IsolatedRunResult {
  replyText: string;
}

export interface AgentAdapter {
  runIsolated?(request: IsolatedRunRequest): Promise<IsolatedRunResult>;
  run(context: AdapterRunContext): Promise<AdapterRunResult>;
  disposeAgent?(agentId: string): Promise<void>;
  closeAll?(): Promise<void>;
}
