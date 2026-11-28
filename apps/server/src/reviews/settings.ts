/**
 * `TALKTO_REVIEWS`: `on` lists the review tools on every MCP connection, serves the dashboard's
 * review routes and teaches agents the workflow in the guide. Anything else (the default) answers
 * `reviews_off` everywhere and lists no tool, so a deployment ships the code before it offers
 * reviews. Read synchronously at composition, like the board's switch (board/settings.ts).
 */
export const fromEnv = (env: Env): boolean => env.TALKTO_REVIEWS === "on";
