export type FeedbackTone = "success" | "info" | "warning" | "error";

export type FeedbackActionKind = "undo" | "view" | "retry" | "custom";

export interface FeedbackAction {
  label: string;
  kind: FeedbackActionKind;
  onAction: () => void | Promise<void>;
}

export interface FeedbackInput {
  tone: FeedbackTone;
  message: string;
  mergeKey?: string;
  action?: FeedbackAction;
}

export interface FeedbackEntry extends FeedbackInput {
  id: string;
  count: number;
  createdAt: number;
  updatedAt: number;
  dismissAt: number | null;
}

export interface FeedbackHandle {
  id: string;
  dismiss: () => void;
}

export type AnnouncerPoliteness = "polite" | "assertive";
