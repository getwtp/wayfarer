# 007 — Phase guards: well formed is not the same as legal now

**Status:** proposed. Drawn from three defects found and fixed on 2026-12-17.

## The invariant

> Every message is handled only in the states where the protocol permits it, and the state may not advance on a message whose precondition was never established.

A parser has two jobs, and they are separate. The first asks **is this message well formed** — right length, right fields, right varints, nothing that wraps or overflows. The second asks **is it legal now** — does the connection's state permit this message, from this peer, at this moment.

Every decoder in this project already does the first job. All three of the day's criticals were the second job being left undone, and each of them produced a session that was "successfully" established without the conversation that establishment is supposed to mean.

## Three instances

### A handshake that completed without a certificate

`wtls` reached `Established` in 0.02 s when the server sent no `Certificate` and no `CertificateVerify`: the client accepted `Finished`, held an empty certificate chain, and reported a verified session. Nothing was malformed. The handshake messages that did arrive were each legal; the predecessor that would have made them meaningful never arrived.

The fix is explicit order state rather than inference, with a distinct alert per violation — `116` for the missing certificate path, `40` for the ordering — and, as a regression, the reproducer that must fail to establish (wtls#23).

### A password sent with no cipher and no MAC

`wayfarer-webssh` performed authentication with no key exchange: 89 bytes of server input were enough to make the client emit `"password" | len 7 | "hunter2"` with no cipher negotiated and no MAC in place, while the interface showed the session open and the fingerprint panel said "not seen yet". The two halves of the UI disagreed because the state was inferred in one place and required in another.

The lesson is not "show the fingerprint sooner". It is that a client which will act on a credential must first require the state the credential was meant to be protected by (wayfarer-webssh#19).

### A terminal error the ABI ignored

`translator`'s ABI, after a legal `ERROR` frame carrying the relay's terminal verdict, still answered `waf_ready = 1`, accepted `waf_write`, and handed out a `DATA` frame; `flush` went around `Carrier::queue`'s own guard rather than through it. Every frame in that sequence was well formed, and the connection had already been told it was over (translator#55).

This is the most instructive of the three, because the guard existed. It sat in the queue, and one caller bypassed it.

## The reviewing rule

> A guard in the queue and a bypass in one caller is worse than no guard, because it looks handled.

A missing guard is found by reading the code and asking what happens at the boundary. A guard with a bypass is found by nothing: it satisfies the reviewer, it satisfies the test that exercises the common path, and it fails only on the path nobody traced. When you add a guard, enumerate every caller — and when you read a guard, ask which caller could have skipped it.

The positive form: **put the guard where the state is known, not where the message arrives.** A guard at the boundary has to re-derive the state and can be bypassed by a second boundary. A guard inside the state machine can only be skipped by skipping the transition — but that is a claim about the code's shape, not a property it has by existing: it holds only while the transition has **one** entry point. Any second path that sets the state bit directly re-creates the bypass this section is about, which is how `flush` got past `Carrier::queue`. When you place a guard, name the transition's entry points first, and if there is more than one, collapsing them is part of the fix rather than an improvement to schedule later.

## Why the suites missed all three

The tests that existed asserted the happy path and the malformed path. All three failures live in a third path: **the well-formed message with an omitted predecessor.**

A fuzzer does not reach that path either, because every individual frame in each reproduction is valid and each arrives at a valid moment for its type — what is missing is something that never arrives. Test suites built from "valid input, invalid input" cannot see a defect whose trigger is an absence.

For each guard, the regression must therefore be written as an ordering: feed the legal message that requires a predecessor, and assert that the connection refuses, fails closed, and says which precondition was missing. The reproducer matters more than the fix, because the fix is one `if` and the reproducer is what keeps it there.

## The related family: unvalidated numbers

The same day produced a second class with the same root: numbers from the peer used as though they were local facts.

- A length added to an offset in `usize`, which wraps at 32 bits and passes a bounds check that was written for a 64-bit machine (translator#49).
- A count off the wire handed straight to `Vec::with_capacity`, asking the allocator for 30 GB, and on the relay side for 68 GB — which does not fail, it aborts, and takes every other session with it (translator#50, posthouse#27).

Both classes reduce to one sentence:

> A value from the peer is a claim until a local check has made it a fact.

A length is a fact only when it is measured against bytes already received. A count is a fact only when it is bounded by data in hand. A phase is a fact only when the state machine set it on a message it accepted.

## Scope of this document

This is a design position, not a wire change: nothing here adds a frame, a field or a vector. Its promised-property table — what each guard asserts, and which test owns it — is still owed to the track A retrospective (`docs/track-a-retrospective.md`), which already asks each pull request to name the test that owns its property and to say whether that test was written after the defect or would have held before it; splitting the two would lose that distinction.

Read alongside `002-translator-api.md`, which defines the ABI these guards protect, and the v2 plan, which proposes the tracks where they apply next.
