/** Build identifier shared by the browser SDK and build artifacts. */
declare const __TALKTO_WEB_RELEASE__: string;
/** A Vite asset imported for its served address (`import url from "./file?url"`). */
declare module "*?url" {
  const url: string;
  export default url;
}
