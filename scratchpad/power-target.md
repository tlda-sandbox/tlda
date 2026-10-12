# Power deck as it should be {#power-target}

The deck as presented on Oct 8 (18 slides), with his changes from the Oct 8 evening, the Oct 9 night and the Oct 11 notes applied: 25 slides. Each slide gives its title and its point, then a tag. Under the slide, each frame says what is on screen and what to notice, followed by the words shown. The picture always sits at the top and the words go under it.
Colors: green = truth, orange = standard or benchmark, blue = center of the estimator's sampling distribution, purple = sampling distribution with simulated intervals, yellow = shaded probability.

# Revisiting the NSW Study

## Who Are These People? — our population is these 445 men
**(changed: sub-bullet, note 1)**
- frame 1: left, 1978 earnings histograms with dots (blue treated, red control, gray pooled). Right, the sampling distribution of mean earnings with its interval.
  - National Supported Work: a 1970s job program for people facing serious barriers to work.
  - 445 men: 185 treated, 260 control.
  - These weren't randomly selected American men. They were recruited into a program for people struggling to find work,
    - often beyond the difficulties associated with their demographic circumstances.
  - Our population for this calculation is these 445 participants.

## What's Random? — random assignment samples the treated group, without replacement
**(changed: text shown from frame 1, em-dash wording, two lines moved in from the next slide; notes 2a, 2b, 3)**
- frame 1: 30 gray dots, Y1…Ym, with a dotted population mean.
- frame 2 (same frame): one randomization colors them blue and red, each group with its mean.
- frame 3 (same frame): a different randomization gives a different sample.
- frame 4 (same frame): only the blue dots and their mean remain.
  - Random assignment is—the way it happened here—literally sampling the treated group.
    - Without replacement.
    - From the population of all study participants.
  - If we're being serious about what's really random—and we should be—we need to make a small change. A multiplicative change.

## How Many Participants? — without replacement, fewer people reach ±$500
**(changed: new title, numbers explained, scale the whole study; notes 4, 5, 6)** (check)
- frame 1: two sampling distributions of the mean at our 445 men. "Last class" (with replacement) and "without replacement" (narrower).
  - At our 185 treated men, last class's interval was ±$1,134. Without replacement it is ±$868.
  - Last class's goal was ±$500. Treating the 185 as sampled with replacement, that took 952 treated men.
- frame 2 (same frame): both redrawn at their planned sizes, both at ±$500.
  - Now grow the whole study, the total number of participants N, keeping 185/445 of them treated.
  - Last class's formula: 2,290 participants, 952 treated.
  - With the factor (N−n)/(N−1): 1,340 participants, 557 treated.
  - Same random mechanism as the homework. Binary outcomes there, earnings here.

## People Like Them — the NSW men have caught up to about 89% of their peers, and we can't rule out full catch-up
**(changed: new opening line, notes 10, 7)**
- frame 1: purple 1978 earnings histograms for the NSW men (blue mean) and the rough CPS peers (orange mean).
  - Let's forget that there was a control group for a minute. Who should we compare to, to see whether the program worked? People like them.
  - In the Current Population Survey: Black men aged 20–35 who earned under $12,500 in 1974 and 1975. 286 men, mean 1978 earnings $7,103.
- frame 2: the NSW mean's sampling distribution with its interval, orange at the CPS mean.
  - Had their earnings gotten roughly back in line with people sharing some of their circumstances?
  - The CPS mean is inside our interval. We can't rule it out.
  - How close would count as success?

# Power Analysis

## Detecting Success — at 80% power, a program as good as the pilot gets funded 80% of the time
**(changed: was "Coverage and Power"; contract framing, success standard at 75% of peer earnings, verdicts No/No/Yes/Yes centered under the picture; #9155718, #9155628, #9157548, #9157787, #9156610, #9177587, notes 16, 18, 19, 23)**
- frame 1: dollar axis. Orange at 75% of peer earnings ($5,327). Green at the pilot mean ($6,349) with blue on it. Purple mound of intervals at n = 185. Many intervals still cross orange.
  - Last class we chose a width and called it precise enough. Now we choose it for what the study should let us say.
  - The contract: an agency funds a larger study and counts 75% of peer earnings as success. It wants a 95% interval entirely above orange.
  - Planning: suppose the truth is the pilot estimate. Using an unbiased estimator, blue coincides with green.
  - Power: how often would we get that interval? The agency asks for 80%.
  - centered: **Should we do this? No.** 185 treated men: 64%.
- frame 2 (same frame): n = 229, narrower.
  - centered: **Should we do this? No.** 229: 73%.
- frame 3 (same frame): n = 273.
  - centered: **Should we do this? Yes.** 273: 80%.
  - 20% of the time, a program that meets the standard still doesn't get funded. That's randomness for you, and 20% is just the agreed convention for how much a proposer has to stomach.
- frame 4 (same frame): n = 546.
  - centered: **Should we do this? Yes. And I'm pretty sure it's going to work.** 546: 98%.

## What We Know and Don't — the study shows us one interval; the truth, the center and the distribution stay hidden
**(new: #9155244, #9157321, #9157370, #9157403, #9157058, #9156973, #9157983; same picture as Detecting Success, annotated, note 20)** (check)
- frame 1: the Detecting Success picture at n = 273.
- frame 2 (same frame): the actual sampling distribution, blue and green are ghosted hard. Orange and the intervals stay.
  - What we have is a point estimate and an estimated sampling distribution that gives a width. Orange is just a line we chose.
  - The green line is what we want, and we never see it. An interval says: I think it's somewhere in here.
- frame 3 (same frame): three intervals highlighted, one central, one in the left tail, one in the right tail. A line in each interval's color marks its lower endpoint.
  - Central: clears orange and contains green.
  - Left tail: misses orange. This is part of the 20%.
  - Right tail: clears orange without containing green. Here nothing guarantees where green is.
  - So 77.5% of deserving studies are funded on an interval containing green. Another 2.5% are funded on a too-high interval.
  - Will deserving studies get funded 80% of the time? Almost. But you still have to think about coverage.

## What Counts as a Good Sample Size? — the two requirements are one distance: 2.80 standard errors
**(new: #9158222, #9158350, #9158371, #9158435, #9158447, #9158469, #9158573; from current: What Counts as a Good Sample Size? and Change the Conventions; note 21)**
- frame 1: standard-error units. Orange at 0 and five intervals. The mound, green, blue guides and 95% range are faint.
  - How effective we expect the program to be (green) and how effective it needs to be (orange): two reference points.
  - If green is right, we want our interval to clear orange 80% of the time. I don't know why that's the standard, but here's what it means in pictures.
- frame 2 (same frame): a dashed cutoff at 1.96, with the interval just touching orange highlighted.
  - For the whole interval to clear orange, the estimate must be 1.96 SE above it.
- frame 3 (same frame): the mound turns solid, green sits at 2.80, and the left 20% is shaded.
  - The 20% risk puts the cutoff 0.84 SE below green.
- frame 4 (same frame): two bars of 1.96 and 0.84.
  - 1.96 + 0.84 = 2.80 SE between green and orange.
- frame 5 (same frame): 99% coverage. The cutoff moves to 2.58 and green to 3.42, with the old positions ghosted.
  - A higher standard of proof: 3.42.
- frame 6 (same frame): 90% power. The cutoff is back at 1.96 and green moves to 3.24.
  - Less tolerated risk: 3.24.
  - These are just conventions, the same ones the FDA uses for trials. Bigger distance means smaller SE, which means more data.

## Okay, I Lied. It's 2.5. — one-sided intervals shrink 2.80 to about 2.5
**(new: #9158401, #9158404, #9158409, #9158415, #9158416, #9158418; from current: Okay, I Lied. It's 2.5.)**
- frame 1: standard-error units. Two-sided intervals around green at 2.80, both 2.5% tails shaded.
  - We know which side we want to be on, so we can put our best foot forward.
- frame 2 (same frame): the intervals become one-sided, with an arrow to the right. Only the right 5% tail is shaded.
  - Send the upper endpoint to infinity, and the lower endpoint moves in to 1.65 SE.
- frame 3 (same frame): the planning picture redone with the cutoff at 1.65 and green at 2.49.
  - 1.65 + 0.84 = 2.49, about 2.5. But let's not split hairs.

## Detecting Futility — the same picture with the standard on the other side; now the best case decides
**(new: #9155596, #9155628, #9155684, #9155688, #9156259, #9157192, #9158611; from current: Detecting Futility and The Best Case)**
- frame 1: dollar axis. Orange at full catch-up ($7,103), to the right of green. n = 501: 80% of intervals lie entirely below orange.
  - Should we stop? The agency cancels after the first wave if the interval is entirely below full catch-up. That standard is out of reach.
  - Same pilot, same supposed truth, a different standard.
  - centered: 501 treated men: 80% of intervals lie entirely below orange.
- frame 2 (same frame): the unseen parts are ghosted. Three intervals are highlighted, each with a matching line at its upper endpoint.
  - Now the deciding value is the largest the interval entertains. If even that falls short, we've shown the shortfall.
  - Same uncertainty, same interval: the decision points the other way.

## Power From Bias — move blue toward orange and power against orange becomes lost coverage of green
**(changed: one line saying orange is just a line too; #9155360)**
- frame 1: dollar axis. Green at $6,349, orange at $7,103. The mound at n = 501 is centered on green.
  - What people don't talk about enough is the power you get from bias. Not like, metaphorically.
  - The green line is just a line, and so is the orange one. Nothing in our design picked it.
  - Coverage and power both count how many intervals cross a line. Coverage is just lack of power to reject the truth.
- frames 2–4 (same frame): the mound slides ¼, ½ and ¾ of the way to orange.
- frame 5 (same frame): the mound sits on orange, and orange fades.
  - It's about the relationship between the blue line and any other line.
  - Sample the CPS population instead of NSW and you're centered on orange.
  - What would have been 80% power against orange is 20% coverage of green.
- frames 6–7 (same frame): n = 1,002, then 2,004. 98%, then 99.99%, exclude green.

## Remember the Red Dots? — the biased picture happens in exactly this study, for the controls
**(new: #9169082, #9169085, #9169093, #9169095, #9169108, #9168982; from current: Remember the Red Dots? and A More Precise Reference?)** (check)
- frame 1: left, observed NSW earnings with blue and red dots. Right, the What's Random? schematic.
  - When do we see that picture? In exactly this study, but for the other group.
- frame 2 (same frame): a second randomization.
- frame 3 (same frame): only the red controls remain.
  - The red controls estimate what these men would earn without the program. We have only 260 of them.
  - A more precise reference: millions of people receive the same treatment, no NSW program.
  - The CPS is a survey, so a CPS subgroup is a legitimate sample from a huge population. Statistically that's fine.

## Imperfect Comparisons — the CPS subgroup differs from the controls, and that moves the mean
**(changed: compare the CPS peers with the NSW controls instead of the treated men; #9168937, #9168982)**
- frame 1: six covariate histograms (age, schooling, Black, Hispanic, married, finished high school), NSW controls against CPS peers.
  - This happens. It's what an imperfect comparison looks like, which is what you're stuck with whenever you aren't running an experiment.
- frame 2 (same frame): the married panel and the reweighting table.
  - Married: 15.4% of NSW controls, 51.4% of CPS peers.
  - Reweight the CPS to the NSW mix and the mean rises from $7,103 to $7,462.
  - Turns out having a family is bad for business. That's not their demographics; that's the comparison.
  - The real question is whether there's enough bias to ruin coverage.

## Real Data, Fake Data — to know coverage, declare the NSW controls the whole target population
**(changed: the target is now the NSW controls, with a picture and an is-this-legit bullet; #9169171, #9169181, #9169199, #9169203; picture from current: Real Data, Fake Data)**
- frame 1: red histogram of NSW control earnings, with a green line at their mean, $4,555.
  - Well, of course, if you want to know coverage, you gotta fake some data. To keep it interesting, let's make it look pretty real.
  - Declare the observed NSW controls the whole target population. Green is its known mean.
  - Is this legit?
    - It's a population with a mean and characteristics for our CPS subgroup to imitate. Imperfectly.
    - Hitting it doesn't guarantee hitting the real NSW untreated mean. If it did, we wouldn't have a precision problem to start with.

## Make It Bigger — copying the CPS sample k times builds the population we sample, with replacement
**(changed: was "Make It Look Real"; copies the CPS sample instead of the matched target; #9167381, #9167407, #9167420, #9169237, #9169246, #9168868; from current: Make It Bigger and Which Population Are We Sampling?)**
- frame 1: the CPS subgroup's 286 records as red dots over its red histogram, blue at the mean.
- frame 2 (same frame): two copies. Same histogram, same mean.
- frame 3 (same frame): four copies.
  - We need the huge population the CPS subgroup was sampled from. Take k copies: more people, same distribution, same mean.
  - Let k grow and sampling without replacement becomes sampling with replacement.
  - Each study: draw n CPS records with replacement, then take the mean ± 1.96 SE. How often does it contain green?

## Repeat The Study — the bigger the study, the more often it misses green
**(changed: sample the CPS with replacement against the NSW-control target; #9169226, #9169237)**
- frame 1: dollar axis. Green at $4,555. A mound of 2,000 simulated studies centered at the CPS mean, $7,103. At n = 30, 51% contain green.
- frames 2–5 (same frame): n = 60, 120, 185, 500. Green is contained 19%, 2%, 0 of 2,000, 0 of 2,000.
  - If a line is right, we want intervals to contain it. If it's wrong, we want them to exclude it.
  - We just gave ourselves power against the truth: coverage = 1 − Pr(interval excludes the truth).

## More Data, More Power — more data, more power against the truth too
**(as presented)**
- frame 1: Repeat The Study at n = 30 ("low power, good coverage") beside n = 185 ("high power, bad coverage").
  - When you collect more data to get more power, you get more power against the truth too.
  - How much bias does it take to do this?

# Calculating Coverage

## Set Up — we compute the coverage of this biased estimator, approximately
**(as presented; its numbers follow the new simulation)** (check)
- frame 1: simulated means and their normal approximation, blue center at $7,103, green truth at $4,555.
  - We act as if the normal approximation were perfect and our intervals perfectly calibrated: estimate ± 1.96σ.

## Which Estimates Hit The Target? — an interval reaches green exactly when green's arms reach its center
**(as presented)**
- frame 1: the normal approximation with blue arms. Which point estimates produce intervals that hit the target?
- frame 2 (same frame): green gets arms, and the area between them is shaded yellow.
  - Coverage = the area of the sampling distribution between green's arms.

## A Standard Normal Area — rewrite the area in standard-error units
**(changed: students do the change of variables first, five minutes; #9155145)** (check)
- frame 1: the shaded picture again, with the integral below it.
  - Five minutes: substitute u = (x − μ̃)/σ. Write down the new endpoints, the new exponent, and what happens to dx.
- frame 2 (same frame): the endpoints.
- frame 3 (same frame): the three-line derivation to a standard-normal integral.

## Summary and Generalization — coverage(bias/SE) = pnorm(1.96 − b) − pnorm(−1.96 − b)
**(as presented)**
- frame 1: the standard normal with the region from −1.96 − bias/SE to 1.96 − bias/SE shaded. Math version, then the R version.

## Examples — bias of a fraction of an SE already costs coverage, and more data multiplies the ratio
**(as presented)**
- frames 1–2: bias/SE = ½ → 92% and 1 → 83%. Then 2 → 48% and 3 → 15%.
- frames 3–6: a pilot at n = 100 with |bias| < ½ SE gives at least 92%. A follow-up at n = 1,600 with the same bias gives at least 48%.

## The Coverage Curve — coverage against bias/SE
**(as presented)**
- frame 1: the curve, with lines at 95% (nominal), 80% (questionable) and 50% (coinflip).

## Back to Power — power is one minus coverage at the distance to the line
**(new: #9156432; picture from current: Back to Power)**
- frame 1: standard-error units. The mound at 0 and orange 2.80 SE away with its arms, the area outside the arms shaded.
  - Remember how power was just one minus coverage? So you already know how to calculate it.
  - Two-sided power = 1 − coverage(d), where d = (center − line)/SE.
  - For success or futility, count only the tail on the side that answers the decision.

## Finding People Like Them — precision bought power and made the bias matter
**(as presented)**
- frame 1: covariate histograms beside the 80%-power picture.
  - We made the study more powerful by increasing its precision. That also made our persistent bias increasingly consequential.
  - One characteristic we hadn't thought much about changed the answer. This is why we do experiments.

## What If They Were Never Exactly Equal? — testing exact equality only measures your power
**(new: #9155144; picture from current: What If They Were Never Exactly Equal?)**
- frame 1: the mound centered on orange with green to its left, at n = 501 and at n = 2,004, side by side.
  - Outside physics and randomized experiments, two things are never exactly equal.
  - Testing whether they are only tells you whether you have the power to say they aren't.
  - McShane, Gal, Gelman, Robert and Tackett, *Abandon Statistical Significance*.

Cut: none of the presented slides. "Coverage and Power" becomes Detecting Success, and "Make It Look Real" becomes Make It Bigger.
