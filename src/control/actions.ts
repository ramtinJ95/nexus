/** The `data-action` of each dashboard button, which actions.js runs and wording.ts names in inbox fixes. */
export const actions = [
  "archive", "unarchive", "start-queued", "delete", "abort", "retry", "retry-pylon", "link-port", "unpublish",
  "cancel-review", "land", "review-again", "approve-item", "cancel-item", "auto-review", "answer",
  "open-session", "close-session", "show-session",
] as const;
export type Action = (typeof actions)[number];
