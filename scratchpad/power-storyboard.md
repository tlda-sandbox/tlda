# Power deck storyboard {#power-sb}

"Power, Bias, and Coverage" as it stands: 3 sections, 33 slides, in deck order. Each slide states its point; under it, one node per frame says what is on screen, what changes, and what the reader should notice, then the words shown with it. Frames marked [same frame] keep the picture's axes; [new frame] changes them.
Colors: green = truth, orange = standard or benchmark, blue = center of the estimator's sampling distribution, purple = sampling distribution with simulated intervals, yellow = shaded probability.
His recorded directions hang one level under the node they concern, as options: (#id) = Oct 8–9 messages, (note N) = his live-read notes of Oct 11. (now: …) says what the current deck already does.
- option (#9333676, #9333850): about 15 slides; fold one-line-per-slide runs back into fragment sequences on one picture; "some are vomit for sure."

# Revisiting the NSW Study — who the people are, what is random, how big, and who to compare them to

## Who Are These People? — our population is these 445 men, not American men
- frame 1 [new frame]: left, 1978 earnings histograms with dots (blue treated, red control, gray pooled); right, the purple sampling distribution of mean earnings with blue center, ±1 and ±1.96 SE guides and an interval bar.
  - text: NSW was a 1970s job program for people with serious barriers; 445 men, 185 treated, 260 control; recruited, often beyond demographic difficulties; population = these 445.
  - option (#9131287): "who are these fucking people?"
  - option (#9155144): the population was "incoherent from beginning to end… set that up hard."
  - option (note 1, pending): "often beyond the difficulties…" as an indented sub-bullet.

## What's Random? — random assignment samples the treated group without replacement
- frame 1 [new frame]: 30 gray dots (Y1…Ym) with a dotted population mean.
- frame 2 [same frame]: one randomization colors them blue/red with group means — assignment picks a sample.
- frame 3 [same frame]: a different randomization — a different sample.
- frame 4 [same frame]: only blue dots and their mean remain — the treated group is the sample.
  - text (all frames): "Random assignment is—the way it happened here—literally sampling the treated group" (footnote: two outcome lists, potential outcomes later); without replacement; from all participants; "If we're being serious… a small change." / "A multiplicative change."
  - option (#9131287): "an experiment… is simply without replacement."
  - option (notes 2a, 2b, 3): text visible from frame 1; em-dash wording; the "multiplicative change" lines moved here. (now: all done)

## How Many Participants? — the without-replacement correction changes how many people we need for ±$500
- frame 1 [new frame]: two sampling distributions of the mean, "Last class" (with replacement) and "Without replacement" (narrower), each with blue guides and an interval bar.
- frame 2 [same frame]: both redrawn at their planned sizes, narrower, at ±$500.
  - text: goal 1.96·SE ≤ $500; grow total N, 185/445 treated; σ̂/√n gives 2,290 total, 952 treated; with (N−n)/(N−1) in pink, 1,340 total, 557 treated; at 445/185 the half-width falls from about $1,134 to $868; same mechanism as the homework.
  - option (notes 4, 5, 6): new header; the numbers "make no sense" unexplained; scale population size, not treated size. (now: renamed from "Same Calculation, One Correction"; totals stated first)

## People Like Them — a peer group in the CPS gives a benchmark; the NSW men went from 34% to 89% of it
- frame 1 [new frame]: two purple 1975 earnings histograms, NSW treated (blue mean) and CPS peers (orange mean).
- frame 2 [same frame]: the same pair in 1978 — the gap has mostly closed.
  - text: set the controls aside, who is a useful comparison? CPS Black men 20–35 under $12,500 in 1974–75, 286 men; before $1,532 vs $4,455 (34%); after $6,349 vs $7,103 (89%); how close counts as success?
  - option (note 10): open with "let's forget that there was a control group for a minute… people like them."
  - option (notes 8, 9): "kind of a mess", doesn't explain its point; fix the styling.
  - option (#9155437): agency "will fund this if you get up to the peer group level."

# Power Analysis — choose the sample size for what the study should let us say
- section card, text: last class we chose a width and called it precise enough; now we choose it for a decision; NSW as pilot for a larger study.
  - option (note 23): this sentence sets up the whole section. (now: here)
  - option (#9155718): titles "detecting success" and "detecting futility."
  - option, not in deck (#9155437, #9155628, #9155602): a framing slide for the contract — "an agency funds a study, and if the first wave… they will cancel it"; we have a pilot.
  - option, not in deck (#9155144): "what role power plays culturally… what people use power for."
  - option, not in deck (#9156401): was NSW actually cancelled, and under what standard?

## Detecting Success — at 80% power, a program as good as the pilot gets funded 80% of the time
- frame 1 [new frame]: dollar axis; orange standard $5,327, green pilot mean $6,349 with blue on it; purple mound of intervals at n = 185, three highlighted — many intervals still cross orange. Verdict: "Should we do this? No." 64%.
- frame 2 [same frame]: n = 229, narrower. "No." 73%.
- frame 3 [same frame]: n = 273. "Yes." 80%.
- frame 4 [same frame]: n = 546. "Yes—and I'm pretty sure it's going to work." 98%.
- frame 5 [same frame]: a colored line at each highlighted interval's lower endpoint — the worst case decides.
  - text: standard = 75% of peer earnings, interval entirely above it; suppose truth = pilot, unbiased so blue coincides; power = how often we get the evidence, agency asks 80%; a deserving program misses funding 20% of the time; lower endpoint = worst case; containing the target is a convention.
  - option (notes 16, 17, 12, 15): outline it as a story from the top: what power is, the standard, the 80%; "has the elements of a story but doesn't tell the story."
  - option (note 18, #9177587, #9177595): arc "No. No. Yes. Fuck yes"; "there has to be a no or ideally 2." (now: No, No, Yes, Yes)
  - option (note 19, #9177565): verdicts centered, not "[giant paragraph] [yes out of nowhere]."
  - option (#9157548): 75%, "because we don't want 80/80% to conflict."
  - option (#9157607): "imagine a pilot study… imagine running it longer… this is what people want."
  - option (#9157848, #9157864): "20% of the time you're gonna meet the standard and still not get funded"; 20% "is just the agreed upon convention."
  - option (notes 11, 13, 14): "Draw the picture" unclear; "(green)" reads as markup; "coincides with the green line." (now: done)
  - option (#9156610, #9156627): picture on top; "add one more which tightens it further"; last beat "I'm pretty sure it's going to work."
  - option (note 20, #9157165, #9157174, #9157321, #9157370, #9157403): what the analyst actually has, on this same picture: actual distribution ghosted hard, three representative intervals for real, one colored line per interval at its worst case; "maybe we just have one picture." (now: frame 5 marks lower endpoints; the separate slide was removed)
  - option, not in deck (#9156973, #9157003, #9158129, #9158134): the joint story — 77.5% of deserving studies meet the standard with green inside; an extra 2.5% of undeserving ones squeak through; "the relationship between the orange line and the green one."
  - option, not in deck (#9157058): move green speculatively across central, left-tail and right-tail intervals; no guarantee in the right tail.
  - option, not in deck (#9157983): "funded 80% of the time? Almost. But you still gotta think about coverage" as the transition.
  - option, not in deck (#9157816, #9157787): 95% is sold only as how people describe uncertainty: "it's in here."

## What Counts as a Good Sample Size? — the two requirements put green 2.80 SE above orange
- frame 1 [new frame]: SE units; orange at 0; five purple intervals; mound, green, blue guides and 95% range faint.
- frame 2 [same frame]: dashed cutoff at 1.96; the interval just touching orange highlighted — clearing orange needs 1.96 SE.
- frame 3 [same frame]: mound solid, green at 2.80, left 20% shaded — the 80% puts the cutoff 0.84 below green.
- frame 4 [same frame]: two bars, 1.96 and 0.84 — together 2.80.
  - text: green = expected effect, orange = needed effect; 95% intervals clear orange 80% of the time if green is right; 1.96 + 0.84 = 2.80 SE.
  - option (#9158350, #9158435): "have everything in place and then draw the annotations in"; "starting with this weird arbitrary standard… they split this into two pieces."
  - option (#9158371): ghost the 95% range, blue lines, most intervals — "this is the one that matters"; "maybe in reverse… 2.8 standard errors."
  - option (#9158469, #9158470): "if green is right, our interval will clear orange 80% of the time… I don't know why that's the standard, but let me tell you what it means pictorially."
  - option (note 21): no text-swapping reveal. (now: text static)

## Okay, I Lied. It's 2.5. — one-sided intervals shrink 2.80 to about 2.5
- frame 1 [new frame]: SE units; mound at green 2.80; five two-sided intervals; both 2.5% tails shaded.
- frame 2 [same frame]: intervals become one-sided (arrow to the right); only the right 5% tail shaded — lower endpoint moves in to 1.65.
- frame 3 [same frame]: planning picture redone: cutoff 1.65, green 2.49, old positions ghosted.
  - text: we know which side we want, best foot forward; 1.65 + 0.84 = 2.49; "let's not split hairs."
  - option (#9158401, #9158404, #9158409, #9158415, #9158416): "our picture, then a back-off slide"; title; two fragments, two-sided then one-sided; ends "let's not split hairs."

## Change the Conventions — coverage and power are conventions; changing either moves green further out
- frame 1 [new frame]: planning picture at 95%/80%: cutoff 1.96, green 2.80.
- frame 2 [same frame]: 99% coverage: cutoff 2.58, green 3.42, old ghosted.
- frame 3 [same frame]: 90% power: cutoff 1.96, green 3.24.
  - text: two requirements, one distance in SE; bigger distance → smaller SE → more data; FDA/ICH E9 link.
  - option (#9158573, #9158579): "you can fuck with 20% and you can fuck with 95%… it's just x standard errors."

## Detecting Futility — the same picture with the standard on the other side
- frame 1 [new frame]: dollar axis; orange at full catch-up $7,103, right of green; n = 501; 80% of intervals entirely below orange.
  - text: Should we stop? stop after a planned first wave if the interval is entirely below; same pilot; power now counts evidence of shortfall; which answer matters depends on the decision.
  - option (#9155684, #9155688): present both: "evidence that something doesn't work if you're thinking about stopping."
  - option (#9156259): "a reachable standard of 80%… an unreachable standard of 100%."
  - option (#9158611, #9158615): "we just flip… blow through it"; then we are in the failure frame for bias.

## The Best Case — for stopping, the upper endpoint decides
- frame 1 [new frame]: SE units, mirrored; orange at 0; actual distribution faint; three colored intervals, a matching line at each upper endpoint.
  - text: deciding value = the largest the interval entertains; same uncertainty, decision points the other way.
  - option (#9157192, #9157403): "do this for futility as well… best case"; one picture, lines matching the intervals.

## Same Picture, Other Direction — the 1.96 + 0.84 geometry, mirrored
- frame 1 [new frame]: mirror of "What Counts…" frame 2: dashed cutoff at −1.96, one interval highlighted.
- frame 2 [same frame]: mound solid, green at −2.80, right 20% shaded.
  - text: upper endpoint touches orange 1.96 SE below; green 0.84 further: 80% detect the shortfall.

## Power From Bias — move the distribution's center and power against green turns into lost coverage
- frame 1 [new frame]: dollar axis; green $6,349, orange $7,103; mound at n = 501 centered on green. 80% exclude orange.
- frames 2–4 [same frame]: the mound slides ¼, ½, ¾ of the way to orange — more bias, more intervals miss green.
- frame 5 [same frame]: the mound sits on orange; orange fades; text turns. 80% exclude green, 20% cover it.
- frame 6 [same frame]: n = 1,002: 98% exclude, 2% cover.
- frame 7 [same frame]: n = 2,004: 99.99% exclude, 0.01% cover.
  - text, frames 1–4: power from bias, not metaphorically; green is just a line; coverage and power both count intervals crossing a line; coverage = lack of power to reject the truth.
  - text, frames 5–7: it is blue against any line; sample CPS and you are centered on orange; 80% power becomes 20% coverage; coverage = 1 − Pr(doesn't cover green).
  - option (#9150792): "a flipbook of moving between" green and orange. (now: frames 2–4)
  - option (#9150936): "fragments are mostly just about changing pictures… 'I will just put the text on the last fragment' is not me."
  - option (#9147113): morning contract, slide "What Does This Have to Do With Bias?": "This is the turn."
  - option (#9150804, #9150820, #9150825): "at the initial sample size… things are fucked… tweak our starting sample size… that's the story." (slide not named)

## Reality and What We're Doing — the study gives one estimate and a width; truth, center and distribution are never seen
- frame 1 [new frame]: SE units; one teal estimate, interval and estimated curve; orange at 0.
- frame 2 [same frame]: the faint actual distribution appears with blue on orange and green far left — none of these come with the data.
  - text: an interval says "somewhere in here"; unbiasedness is the reason to center it there, bias takes it away.
  - option (#9155244, #9157321): "reality versus what you're doing… the green line is something you want and you don't see"; actual distribution invisible, estimate "maybe a teal line."

## A Spectrum of Comparisons — the benchmark is one arbitrary choice; others sit nearer or farther
- frame 1 [new frame]: green and orange; mound centered halfway. "A smaller discrepancy."
- frame 2 [same frame]: centered on orange. "Our rough CPS benchmark."
- frame 3 [same frame]: centered beyond orange. "An even worse comparison."
  - text: nothing in our design picked it; what matters is center-to-target distance in SE.
  - option (#9155144, #9155360): "the thing we want power against is arbitrary… not related to our design."
  - option (#9167606, #9167552): matching might land between green and orange (he was unsure it belongs).

## Remember the Red Dots? — this study already has the biased-comparison picture, for the controls
- frame 1 [new frame]: left, observed NSW earnings (as on "Who Are These People?"); right, the "What's Random?" schematic.
- frame 2 [same frame]: second randomization.
- frame 3 [same frame]: only the red controls remain.
  - text: red controls estimate earnings without the program; 260 of 445 observed.
  - option (#9169082, #9169085, #9169093): "get the turn right… in exactly this study… but for the other group… remember the red dots?"
  - option (#9169095, #9169108): histograms in red; "the little sampling animation but with the side flipped."
  - option (#9169067, #9169072): true only in potential outcomes; "footnote forward ref."

## A More Precise Reference? — CPS non-participants are many more people with the same treatment: no program
- frame 1 [new frame]: two red earnings histograms on one range: NSW controls (260), CPS subgroup (286).
  - text: sampling the CPS subgroup is fine; using its mean for NSW's untreated mean is the gamble.
  - option (#9168939, #9168982, #9169037, #9169047): "the LaLonde idea… a million people receiving the same treatment… it's subgroup, because the CPS is a survey… statistically totally fine."

## Imperfect Comparisons — the populations differ, e.g. in marriage, and that moves the mean
- frame 1 [new frame]: six covariate histograms, NSW controls vs CPS peers.
  - text: "This happens"; outside experiments this is what you're stuck with.
- frame 2 [same frame]: text turns to marriage: 15.4% vs 51.4% married; reweighting to the NSW mix moves $7,103 to $7,462.
  - text: "Turns out having a family is bad for business"; the question is whether the bias ruins coverage.
  - option (#9147113): morning contract slide "Imperfect Comparisons."

## Real Data, Fake Data — to know coverage, declare the NSW controls the whole target population
- frame 1 [new frame]: red NSW control earnings, green mean $4,555.
  - text: make fake data look real; is this legit? a population to imitate, imperfectly; hitting it doesn't guarantee the real mean.
  - option (#9147113, #9169171, #9169181, #9169203): "you gotta fake some shit"; legit synthetic target; "if that were true you wouldn't have a precision issue"; an is-this-legit bullet with sub-bullets.

## Make It Bigger — copying the CPS sample k times builds a population we can sample with replacement
- frame 1 [new frame]: CPS records as red dots in one band over a red histogram; blue mean.
- frame 2 [same frame]: two copies — same histogram, same mean.
- frame 3 [same frame]: four copies.
  - text: k → ∞ turns sampling without replacement into with replacement.
  - option (#9167381, #9167420, #9169246): "sad to lose my copying thing"; "same mean, same histogram entirely"; "take k to infinity."

## Which Population Are We Sampling? — target = NSW controls (green), data = CPS draws (blue)
- frame 1 [new frame]: two red histograms, NSW controls with green mean, CPS peers with blue mean.
  - text: CPS mean $7,103 vs green $4,555; each study draws n with replacement, mean ± 1.96 SE; how often does it contain green?
  - option (#9168866, #9168868): "what is the population we are sampling."

## Repeat The Study — larger studies miss green more often
- frame 1 [new frame]: green $4,555; mound of 2,000 studies centered at $7,103; n = 30: 51% contain green.
- frames 2–5 [same frame]: n = 60 (19%), 120 (2%), 185 (0 of 2,000), 500 (0 of 2,000).
  - text: off by $2,548; "we just gave ourselves power against the truth"; coverage = 1 − Pr(excludes truth).

## More Data, More Power — more data, more power against the truth too
- frame 1 [new frame]: "Repeat The Study" at n = 30 and n = 185 side by side.
  - text: How much bias does it take?

# Calculating Coverage — coverage of a biased estimator is a standard-normal area

## Set Up — n = 30, bias $2,548; assume normal and perfectly calibrated
- frame 1 [new frame]: simulated means and their normal approximation, blue center, green truth to the left.

## Which Estimates Hit The Target? — an interval reaches green iff green's arms reach its center
- frame 1 [new frame]: red normal mound with blue arms.
- frame 2: empty (picture and text fade out).
- frame 3 [same frame as 1]: green arms, area between them shaded yellow.
  - text: coverage = integral of the density between green's arms.

## Everything in Standard Errors — same area, different ruler
- frame 1 [new frame]: the shaded region in dollars and in SE units side by side; green at −bias/SE.
  - option (#9158603): "Everything is in standard error units" as the better way than the change of variables.

## Five Minutes — students rewrite the integral in SE units
- no picture; integral and the substitution to do.
  - option (#9155145): "the kind of finicky thing I 100% cannot do myself in front of someone."

## A Standard Normal Area — the solution
- frame 1 [new frame]: same picture as "Which Estimates…" frame 3; "You struggled, didn't you? Me too."; derivation.

## Summary and Generalization — coverage(bias/SE) = pnorm(1.96 − b) − pnorm(−1.96 − b)
- frame 1 [new frame]: standard normal with shaded region; math version; R function.

## Examples — small bias/SE ratios already cost coverage, and more data multiplies the ratio
- frame 1 [new frame]: bias/SE ½ → 92%, 1 → 83%.
- frame 2 [same frame]: 2 → 48%, 3 → 15%.
- frame 3 [new frame]: pilot mound at 0.5 SE with intervals; n = 100, |bias| < ½ SE; coverage?
- frame 4: "At least 92%."
- frame 5 [same frame]: mound narrows to ¼; follow-up n = 1,600; coverage?
- frame 6: "At least 48%", since bias/SE grows ×4 to ≤ 2.

## The Coverage Curve — coverage against bias/SE
- frame 1 [new frame]: curve with lines at 95%, 80%, 50% (nominal, questionable, coinflip).

## Back to Power — power is 1 − coverage at the distance to the line
- frame 1 [new frame]: SE units; mound at 0; orange at −2.80 with dotted arms; area outside the arms shaded.
  - text: d = (center − line)/SE; success or futility counts one tail.
  - option (#9156432): "power was just one minus coverage… I already told you how to do that."

## Finding People Like Them — precision bought power and made the bias matter; this is why we do experiments
- frame 1 [new frame]: covariate histograms beside the n = 501 power picture.

## What If They Were Never Exactly Equal? — testing exact equality only measures your power
- frame 1 [new frame]: mound on orange with green truth, at n = 501 and n = 2,004 side by side.
  - text: McShane, Gal, Gelman et al., *Abandon Statistical Significance*.
  - option (#9155144): "conclude with Andrew Gelman's story… I wanna close there."
