// The web-search fallback behind the lyrics button on the guest remote.
//
// It only ever runs for the songs the app could NOT find lyrics for, which
// makes it both the last resort and the one the guest notices. Handing Google a
// raw YouTube title ("ทิ้ง : แหม่ม พัชริดา [Official MV]") buries the song under
// video results, which is exactly the Googling this button was added to save.
//
// Run:  node tests/js/remote-lyrics-search.test.mjs

import { cleanForSearch, webSearchUrl } from "../../static/remote/title.js";

let pass = 0,
  fail = 0;
const check = (what, ok, extra = "") => {
  if (ok) {
    pass++;
    console.log(`  ok   ${what}`);
  } else {
    fail++;
    console.log(`  FAIL ${what}${extra ? ` — ${extra}` : ""}`);
  }
};
const eq = (what, got, want) => check(what, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// ─── stripping the uploader's decoration ───

eq(
  "drops a trailing [Official MV]",
  cleanForSearch("ทิ้ง : แหม่ม พัชริดา [Official MV]"),
  "ทิ้ง : แหม่ม พัชริดา",
);
eq(
  "drops a parenthesised romanisation and the bracket tag",
  cleanForSearch("ภาพจำ -  ป๊อบ ปองกูล (POP PONGKOOL) [Official MV]"),
  "ภาพจำ - ป๊อบ ปองกูล",
);
eq(
  "drops a trailing | COVER and the bar with it",
  cleanForSearch("แบบไหนที่เธอรัก - โอ๊ต ปราโมทย์ X ZEAL X MADPUPPETSTUDIO | COVER"),
  "แบบไหนที่เธอรัก - โอ๊ต ปราโมทย์ X ZEAL X MADPUPPETSTUDIO",
);
eq("collapses the double space an upload left behind", cleanForSearch("เธอ  -  COCKTAIL"), "เธอ - COCKTAIL");

// ─── leaving a clean title alone ───

eq("a plain 'artist - song' is untouched", cleanForSearch("Taylor Swift - Blank Space"), "Taylor Swift - Blank Space");
check("the artist's own name survives even when it reads like noise", cleanForSearch("Live Lounge - Adele").includes("Adele"));

// ─── the search URL ───

const url = webSearchUrl("ทิ้ง : แหม่ม พัชริดา [Official MV]");
check("asks for lyrics, in Thai, not just the title", decodeURIComponent(url).endsWith(" เนื้อเพลง"));
check("the decoration never reaches the query", !decodeURIComponent(url).includes("Official"));
check("the title is percent-encoded, so Thai survives the URL", url.startsWith("https://www.google.com/search?q=%"));

// ─── degenerate input ───

eq("nothing but decoration cleans to empty", cleanForSearch("[Official MV]"), "");
check(
  "a title that is ALL decoration falls back to the raw title rather than searching for nothing",
  decodeURIComponent(webSearchUrl("[Official MV]")).includes("[Official MV]"),
);
eq("no title at all does not throw", cleanForSearch(undefined), "");
check("no title at all still yields a usable URL", webSearchUrl("").startsWith("https://www.google.com/search?q="));

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
