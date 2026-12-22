/**
 * How apps that fetch a link to show a preview of it name themselves. Signal says it is WhatsApp,
 * and Apple's Messages says it is Facebook and Twitter.
 */
const PREVIEW =
  /^WhatsApp\/|facebookexternalhit|facebot|twitterbot|telegrambot|slackbot|discordbot|linkedinbot|skypeuripreview|googlemessages|google-pagerenderer/i;

/** Whether a request comes from a chat app's preview rather than from a guest. */
export function isLinkPreview(userAgent: string | undefined): boolean {
  return userAgent !== undefined && PREVIEW.test(userAgent);
}
