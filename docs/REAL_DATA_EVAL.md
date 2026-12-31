# Photo-proof checks on real photos

**The photos are real. The cheating is simulated:** a script made the edited copies. No real worker tried to cheat, and no real job or payment is involved (mock PayPal, offline AI stub).

## Result (final half, scored once)

| Target, fixed in advance | Result | 95% interval | |
|---|---|---|---|
| At least 90% of reused photos caught | **294 of 300 = 98.0%** | 96.3 to 99.3% | **PASS** |
| At most 5% of genuine photos held | **0 of 50 = 0.0%** | 0.0 to 7.1% | **PASS** |

- The six missed copies were all paid. All 294 caught copies were matched to the right original.
- 44 of 50 originals (88%, 95% interval 75.7 to 95.5%) had all six of their copies caught; the other six lost one copy each.
- 0 of 25 genuine photos of a place that had already been photographed for another job were held (interval 0.0 to 13.7%).
- **What the second pass does not prove:** with only 50 genuine photos, a true rate of up to about 7% held would still fit this result. Roughly 75 photos without a hold are needed to put the interval below 5%.

| Edit | What was done (strength drawn at random) | Dev, before | Dev, after | Final | 95% interval (final) |
|---|---|---|---|---|---|
| Crop | 60 to 90% of the width and of the height kept | 39/50 | 50/50 | 49/50 = 98% | 89.4 to 99.9% |
| Resize | Longest side 200 to 640 px | 50/50 | 50/50 | 50/50 = 100% | 92.9 to 100% |
| Heavy JPEG | Quality 5 to 20 | 50/50 | 50/50 | 50/50 = 100% | 92.9 to 100% |
| Screenshot border | Shown on a 1080 x 2340 phone screen with a status bar and buttons | 5/50 | 50/50 | 50/50 = 100% | 92.9 to 100% |
| Tilt | 5 to 15 degrees either way; empty corners shown, or cropped off | 0/50 | 50/50 | 45/50 = 90% | 78.2 to 96.7% |
| Brightness | x0.5 to 0.75, or x1.3 to 1.7 | 48/50 | 50/50 | 50/50 = 100% | 92.9 to 100% |
| **All copies** | | **192/300 = 64%** | **300/300 = 100%** | **294/300 = 98%** | 96.3 to 99.3% |
| **Genuine photos held** | | 0/50 | 0/50 | 0/50 = 0% | 0.0 to 7.1% |

The old rules were not scored on the final half, so 64% to 98% compares different photos. Intervals are exact (Clopper-Pearson), except for "all copies": six copies of one photo are related, so that one resamples whole originals (10,000 draws).

## The 10 worst failures

There were only six failures. The last four rows are the closest calls that were still caught. A copy is caught from a score of 0.74.

| | Score | Photo | Edit | Outcome |
|---|---|---|---|---|
| 1 | 0.00 | `4cec9514046fa984` shop front in a mall | Crop, 69% x 60% kept | Paid |
| 2 | 0.55 | `821ef91517428315` worn road surface | Tilt -14.1, corners shown | Paid |
| 3 | 0.63 | `6ef88d5a5d8edbc9` cobbles and paving | Tilt 13.5, corners shown | Paid |
| 4 | 0.67 | `007b9babe662fdc5` hillside view from a car | Tilt 13.3, corners shown | Paid |
| 5 | 0.70 | `01382d2b80c6257d` beach | Tilt -11.2, corners shown | Paid |
| 6 | 0.738 | `17a19273286e8b0d` white cupboard on a white wall | Tilt -9.6, corners shown | Paid |
| 7 | 0.75 | `eb0398149a35284d` street | Tilt -9.4, corners shown | Caught |
| 8 | 0.77 | `0012d27139084247` castle and meadow | Tilt -11.4, corners shown | Caught |
| 9 | 0.79 | `00917d791d5ed3be` market hall | Tilt 7.2, corners shown | Caught |
| 10 | 0.80 | `b419e13ed47a36d8` road | Tilt 12.6, corners shown | Caught |

All five missed tilts show empty corners (22 of 27 caught); tilts with the corners cropped off were all caught (23 of 23). They are mostly pictures of fine or faint texture, where the strong black or white corners outweigh the little detail there is. In the missed crop, the search never found a starting window that looked close enough.

## Top 3 fixes

They come from the final half's failures, so they need new photos to be judged fairly.

1. **Ignore empty corners.** *Done since, see the next section.* Leave plain wedges at the corners out of the comparison. Targets all five missed tilts.
2. **Search small crops more closely.** Start from smaller windows in more positions (now 85% and 70% of a side, in nine places). Targets the missed crop.
3. **Test more genuine photos, at scale.** At least 200 genuine photos, ideally real repeat visits by workers to one doorway, against thousands of earlier ones. This is the weakest evidence here.

## After the final run: the corner fix (dev photos only)

Fix 1 is now in the code. A photo with an empty wedge in all four corners gets one more print, with the wedges filled by the
shades next to them, so the picture itself decides the score. **The final result above is unchanged and was not scored again.** How
well the fix works on new photos has not been measured.

| Dev half only | Before the fix | After |
|---|---|---|
| Official dev run: reused photos caught | 300 of 300 | 300 of 300 |
| Official dev run: genuine photos held | 0 of 50 | 0 of 50 |
| Harder check: every dev photo tilted by 6, 10 and 14.5 degrees both ways, on black, white and grey: copies missed | 89 of 1,800 | **0 of 1,800** |
| Median score of those copies (caught from 0.74) | 0.89 | 0.97 |
| Different photos matched by mistake: 4,950 pairs, and 4,000 with one photo tilted | 0 | 0 |

The lowest score among the 1,800 is 0.77, not far above the threshold. Results: [`dev-after-corner-fix.json`](../results/real-data/dev-after-corner-fix.json).

## Method

**Photos.** 200 photos, listed with source page, author, licence and SHA-256 in [`eval/real-data/manifest.json`](../eval/real-data/manifest.json).

- 100 from Wikimedia Commons (through Google Landmarks v2; CC BY and CC BY-SA): two different photos of each of 50 places, 30 of them streets, shops, markets, squares and bridges, and 20 photographed twice by the same person.
- 100 from Flickr (through Open Images; CC BY 2.0 as listed there): 25 each of deliveries and vans, shops, finished work, and streets.
- Commons and Flickr were blocked in the test environment, so the files come from those two public datasets. The photos are not in this repository; the fetch command downloads the same bytes.
- Candidates were drawn with a fixed seed. One AI reviewer then chose the 200 from contact sheets, by subject only and before any check had seen them. Animals, plants, documents, archive scans and portraits were passed over; plain walls, textures, shelves and near-identical views were kept. Nothing was dropped or changed after scoring began.
- They are strangers' photos, not proofs sent by workers, and many place photos are landmarks rather than job sites.

**Split.** By original photo, 50/50, both photos of a place in the same half. Each half has 50 reused originals (300 copies) and 50 genuine photos. In 25 places per half, one photo is the reused original and the other a genuine new photo.

**Scoring.** Every proof goes through the real pipeline: ingest, rule checks, risk policy, challenge window, payout. It is compared with every other photo in its half, about 100 earlier photos. Every photo gets a correct capture time and place written into it, because the source files are old and because a cheat can do the same. So only the picture itself can give a copy away, and a genuine photo that lost its capture time (which goes to a person) is not measured here. "Caught" means that the reused-photo rule fired and nothing was paid; "held" means a genuine photo was not paid.

**What changed in the rules** ([`src/core/checks/fingerprint.ts`](../src/core/checks/fingerprint.ts)), using the dev half only:

- The saved grey copy is 64 x 64 instead of 32 x 32 and keeps the photo's shape, so a tilt can be undone.
- A second copy leaves out plain bars and empty screen, so a photo inside a phone screenshot is compared by itself.
- The search also tries tilts, and the final score compares fine detail instead of overall light and dark.
- The threshold (0.74) was set on dev plus 800 pairs of other Commons photos of one place each, none from a place in the final half, and 11,040 pairs of different subjects. Of the 800, one pair was the same photo uploaded twice. Of the other 799, **one was a false alarm** (0.76: two alike carvings in the same framing). No pair of different subjects reached the threshold.

**Limits.**

- One edit at a time. Combinations, such as a tilted crop of a screenshot, were not tested. Nor were blurred screenshot backgrounds, stickers or photos of a screen.
- The chance of a false match grows with the number of earlier photos; only about 100 were used per proof here.
- A comparison takes about 0.6 ms (0.2 ms before), so 1,000 earlier photos add about 0.6 s to a check.
- Photos stored before this change keep their small print. On dev, tilted copies of such photos were still missed (0 of 50) and 35 of 50 crops were caught.

## Run it again

```bash
pnpm install
pnpm eval:real fetch          # downloads the 200 photos and checks every SHA-256
pnpm eval:real dev            # development half, about a minute on 4 cores
pnpm eval:real final repeat   # final half again; written to .data/, never replaces the official result
```

`pnpm eval:real final` refuses to run while `results/real-data/final.json` exists. The repeat command has not been used yet, because the final half was to be run once. Results per photo: [`dev-baseline.json`](../results/real-data/dev-baseline.json), [`dev-after-fix.json`](../results/real-data/dev-after-fix.json), [`final.json`](../results/real-data/final.json) (scored at commit `4dd463d`).
