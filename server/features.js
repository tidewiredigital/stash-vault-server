// What optional modules add to this server. The public server ships none; a full build adds the download client,
// which fills these in when it loads. /api/capabilities reports them so the app knows what to show.
export const features = {
  /** the optional download module is installed (so its setup screens can show before anything is configured) */
  downloadsModule: false,
  indexers: (req) => false,
  downloads: (req) => false,
  /** Send to Server may save videos and streams from a page (off in the public server: it saves images only, in line
   *  with the App Store app, which never asks for video) */
  pageVideo: false,
  /** Send to Server may use the sign-in cookies the app passes along for a page (off in the public server) */
  siteLogins: false,
};
