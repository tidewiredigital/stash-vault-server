// What optional modules add to this server. The public server ships none; a full build adds the download client,
// which fills these in when it loads. /api/capabilities reports them so the app knows what to show.
export const features = {
  /** the optional download module is installed (so its setup screens can show before anything is configured) */
  downloadsModule: false,
  indexers: (req) => false,
  downloads: (req) => false,
};
