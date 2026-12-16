import { parseUploadFileName } from "../server/identify.mjs";

const cases = [
  { file: "真相捕捉-s02e01.mkv", expect: { season: 2, episode: 1, searchTitle: "真相捕捉" } },
  { file: "真相捕捉-s02e12.mkv", expect: { season: 2, episode: 12, searchTitle: "真相捕捉" } },
  { file: "The.Capture.S02E03.1080p.WEB-DL.mkv", expect: { season: 2, episode: 3 } },
  { file: "ve-12345.mkv", expectDirect: { itemType: "ve", itemId: 12345 } },
  { file: "真相捕捉/第二季/第03集.mkv", expect: { season: 2, episode: 3, searchTitle: "真相捕捉" } },
  { file: "海贼王-s01e1100.mkv", expect: { season: 1, episode: 1100, searchTitle: "海贼王" } },
];

let failed = 0;
for (const c of cases) {
  const r = parseUploadFileName(c.file);
  let ok = true;
  if (c.expectDirect) {
    ok = r.directTarget?.itemType === c.expectDirect.itemType && r.directTarget?.itemId === c.expectDirect.itemId;
  } else {
    for (const [k, v] of Object.entries(c.expect)) if (r[k] !== v) ok = false;
  }
  if (!ok) failed++;
  console.log((ok ? "PASS" : "FAIL") + "  " + c.file + "\n      " + JSON.stringify({ season: r.season, episode: r.episode, searchTitle: r.searchTitle, directTarget: r.directTarget }));
}
console.log(failed ? `\n${failed} 个失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
