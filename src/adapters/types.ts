import type { AdapterKind, ChannelConfig, ChannelConnection, ExecutionResult, PublishJob } from "../types.js";

export interface AdapterExecutionOptions {
  dryRun?: boolean;
  headless?: boolean;
  /**
   * Asked once the browser profile is free, which can take a while. An answer means that the post must not
   * go out any more, and it is the result then.
   */
  stopBeforeStart?: () => ExecutionResult | undefined;
  /** Ids of posts on this account that are out already. Asked right before the click, because another can go out while this one waits. */
  savedRemoteIds?: () => string[];
}

export interface PublishAdapter {
  readonly kind: AdapterKind;
  execute(
    job: PublishJob,
    channel: ChannelConfig,
    connection: ChannelConnection,
    options?: AdapterExecutionOptions,
  ): Promise<ExecutionResult>;
}
