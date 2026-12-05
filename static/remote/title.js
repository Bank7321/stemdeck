// The web-search fallback behind the remote's lyrics button: when the app has no
// real lyrics for a queued song, the guest is sent to search the web instead.
//
// A YouTube title carries "[Official MV]", "(Lyric Video)", "| COVER" and the
// like, which is noise in a lyrics search. The backend's clean_title() in
// app/api/lyrics.py strips the same things before it queries LRCLIB -- keep the
// two lists in step; this one exists because the fallback never reaches the
// backend.

export const cleanForSearch = (title) =>
  String(title || "")
    .replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, " ")
    .replace(/\b(official|mv|m\/v|music video|lyrics?|lyric video|audio|hd|hq|4k|1080p|full|teaser|live|cover|ost\.?)\b/gi, " ")
    .replace(/[|/•·~_"'“”‘’]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "");

export const webSearchUrl = (title) =>
  `https://www.google.com/search?q=${encodeURIComponent((cleanForSearch(title) || title) + " เนื้อเพลง")}`;
