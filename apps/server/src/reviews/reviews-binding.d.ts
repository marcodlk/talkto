// `wrangler types` reads the default wrangler.jsonc, which does not set the switch: a deployment
// turns reviews on with TALKTO_REVIEWS=on once it is ready to offer them.
interface Env {
  /** `on` offers document reviews (reviews/settings.ts); anything else keeps them off. */
  readonly TALKTO_REVIEWS?: string;
}
