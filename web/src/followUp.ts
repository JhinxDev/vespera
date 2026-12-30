import type { BootstrapPayload, ChannelConnection } from "./types";

/**
 * Vespera does not post follow-up comments; they are a note to post by hand. The one exception is an
 * account that publishes through Instagram's own API, which adds the text as the first comment.
 */
export function instagramPostsComment(data: BootstrapPayload, channelId: string, connection?: ChannelConnection): boolean {
  if (!connection || connection.platform !== "instagram" || connection.adapter === "webhook") return false;
  return (
    connection.adapter === "instagram_graph_api" ||
    Boolean(data.oauthConnections?.some(o => o.channelId === channelId && o.platform === "instagram"))
  );
}
