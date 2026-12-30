/** What Vespera can do with a comment on each platform. */
export const canCommentReply = (platform: string) => ["youtube", "tiktok", "reddit"].includes(platform.toLowerCase());
export const canCommentLike = (platform: string) => ["youtube", "tiktok"].includes(platform.toLowerCase());
export const canCommentHeart = (platform: string) => platform.toLowerCase() === "youtube";
