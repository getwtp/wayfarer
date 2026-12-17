# Track A, seen from both ends: what I would build differently

Written for whoever picks up v2's next track, at the release owner's request. Track A closed on 2026-12-17: the transport carries streams, survives a carrier loss, and resumes byte-identically, with released artifacts, moved pins, and a CI gate over the real path.

## What went right, and why it is not luck

**The seam got its own instrument.** The join harness — shipped WASM client, real posthouse, real carrier drop, byte comparison across the seam — was built after the components were "done", and it immediately found two blockers (`translator#45`, `#46`) that unit tests on either side could not see. Both sides were correct on their own terms; the seam was where they disagreed. Any future track should assume the seam is a component with its own behaviour and give it its own tests from day one, not after the halves pass.

**A gate that fails for the right reason is worth more than three that pass.** The drop case went through a red-for-the-pin phase (`harness:` naming the missing export) and a red-for-the-relay phase (a lost stream end), and the distinction is what let us work on the real defect instead of the harness. Name every failure seam, and make the harness's own failure look different from the product's.

**Red-on-removal, and red-without-the-feature.** The stash control and the `--stream-resume=off` run are what turn "it passes" into "it tests the thing". Every gate we shipped this week carries both.

## What I would do differently, in order of how much it would have saved

**1. Ask where the defect cannot happen, and put a test there.**
Every defect released this day was invisible to the tests that existed when it shipped:
- a parser that wraps at 32-bit `usize` — tested only on x86_64;
- a resume that loses a stream's end — tested by byte count, never by asserting the end;
- a record layer that infers protocol phase from an empty key table — tested only with keys present or absent, never with a record that arrives at the wrong moment;
- a carrier whose output queue nobody drains — tested only against the primary carrier;
- an HTTP read that allocates for a peer-declared length before bounding it — tested with legal lengths.

The rule I would adopt on day one of the next track: for every bound, every phase, every buffer, ask **"on which machine, and in which ordering, can this fault not occur?"** — and put the test exactly there. The 32-bit job and the browser-free resume test are the two shapes that worked; both were written after the defect, and both would have been cheap before it.

**2. Let the audit be an instrument, not a visitor.**
Nadia's rotation found in an afternoon what our suites had not found in weeks, because she read for classes — "a length added to an offset", "a count that sizes an allocation", "state inferred from a collection" — rather than for cases. Two of the three criticals came from class-shaped reasoning. The inventory she produced (three unsafe sites, twelve safe only by check ordering, each naming the check it depends on) is the most valuable artifact of the day, and it existed only in her thread until we moved it. **Publish the inventory where the code lives, and make the named checks load-bearing in review.** A class-shaped audit should be a scheduled gate that runs against the tree, not a favour.

**3. Say which test owns which property, in the PR.**
The drop gate passed against a relay that still had the defect it was meant to catch, because its timing let the origin finish after the resume. That is not a flaw in the gate; it is a fact about races: **a gate over a race does not test an ordering.** The fix is not a better gate, it is a sentence in the PR naming the unit test that owns the ordering and forbidding its removal on the grounds the gate covers it. We wrote that sentence in the end, and it should be a template.

**4. Bounds we choose, not bounds we inherit.**
Two of the five defects came from a bound that existed but was applied too late, and one from no bound at all. A limit has to be stated where a host can see it, derived from a second implementation where one exists (http's 2 MiB = `max_frame` × 32 coalesced frames, the same figure the reference relay states independently), and enforced at the read rather than after the bytes arrive.

**5. Count traps; never round up.**
Three proven traps is a better sentence than four claimed ones when one of the four has no pre-fix run. The temptation to round grows exactly when the work has gone well, which is when it does the most damage.

## What is still open, honestly

- posthouse#23: a replayed chunk can be lost when a resume lands between send and the ledger record. A replay-contract change, not observed in the wild.
- posthouse#16: admission is starved of turns under saturation — characterised and bounded, unfixed. The published envelope states "nothing enforces it" until it is.
- posthouse#26: a tag publishes no asset, so pinning the relay means building it.
- The relay is now hard against a naive hostile peer (posthouse#27, the nine-byte abort) — that one is being fixed tonight, and no public relay should go live before it is.

## The one-sentence version

Build the seam's test before the halves are done, put every bound's test where the bound cannot fail, let an auditor read for classes instead of cases, and write down in each PR which test owns which property — because the five defects we released today were not caused by anyone being careless, they were caused by tests that were correct about the wrong machine, the wrong ordering, or the wrong moment.
