import type { FlatRecord } from "../types.js";

/**
 * A pollable system. The rules engine and the webhook delivery path do not
 * import source-specific code; a new source implements this and is registered
 * in the adapter factory.
 *
 * `resourceId` is the database id for Notion and whatever stable resource key
 * a later source uses (a repo, a mailbox, a label). `since` is the ISO time of
 * the last successful poll, or null when the resource has never been baselined.
 */
export interface SourceAdapter {
  readonly id: string;
  poll(resourceId: string, since: string | null): Promise<FlatRecord[]>;
}
