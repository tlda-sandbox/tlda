# Sampling without Replacement: current outline and proposed structure {#swor}

Marks: **[his]** = from your fall-2024 Lecture 3 / calibration deck, or dictated by you. **[agent Sep 10]** = written by an agent on Sep 10, when it split the chapter out of your deck. **[Sep 15]** = written in the in-app session on the day you taught it; the edit records don't say who typed it. **[agent Oct]** = later agent edits. **COPY** = pasted from the with-replacement chapter.

## 1. Current chapter

# Review: Sampling with Replacement
- [his, dictated Oct 11] Last chapter we found a sampling distribution in two stages: 1. partial marginalization (calls to responses), 2. full marginalization (responses to their sum).
- [Sep 15] "Think back to three calls to ten voters, with replacement" plus the setup with $m_1$ and $m_0$. You said this isn't a sentence.
- [COPY, word for word from the with-replacement three-call solution] Each of the eight things you could hear has three counts under it, out of $10^3$.
- [COPY] Figure: the partially and fully marginalized three-call tables with $m_0^3/10^3$ and so on.
- [COPY] "The left-hand column … carries the multipliers 1, 3, 3, 1."
- [Sep 15] Rows with one Yes have equal probability because moving the Yes rearranges the factors.
- [Sep 15] "Look at the cards you've laid out…" (imperative).
- [COPY, word for word from the with-replacement three-calls card box] "Understanding partial marginalization": swap a card for another of the same colour.
- [COPY, word for word] "Understanding full marginalization": reorder the cards.
- [Sep 15] The $n$-call binomial formulas, sequence probability and sum probability. This repeats the with-replacement Step 1 and Step 2.
- [Sep 15] Why the sum-probability line holds: rearranging only rearranges factors. Repeats the with-replacement chapter.
- [Sep 15] The binomial coefficient, named again.
  ### Check with R
  - [Sep 15] A paragraph on the cell's inputs, then a `dbinom` cell. You rejected this ("checking your responses with R? No.").
- [Sep 15] Both steps were counting and multiplying.
- [Sep 15] Now we sample without replacement: we can't call the same person twice.
- [Sep 15] "Which step changes? What stays the same? Think about it." Your Oct 6 outline calls this the chapter's best line. "Think about it" is an imperative.
## Sampling without Replacement: Two Exercises
- [Sep 15] The answer: the probability column changes and the second step stays.
- [Sep 15] "With that in mind, work through the two exercises below" (imperative).
### Three Calls from Ten People
- [Sep 15] Deal three cards; "this is the *hypergeometric distribution*". The distribution is named before anyone has computed it.
- [Sep 15] Exercise "Three Calls": 7 red and 3 black or your own counts, eight sequences, then combine them, with a checkpoint.
- [Sep 15] Paragraph on the cell's inputs ("Use the same inputs as in the review"), then a `dhyper` webR cell.
- [Sep 15] Solution: 720 call sequences, Yes-Yes-No is 126/720, the two tables, the 1, 3, 3, 1 multipliers survive.
### Generalize Your Answer
- [Sep 15] Exercise "$n$ Calls", plus spot-check and R-check paragraphs. Your HW4 links to this exercise's anchor for "the distribution of a pair of responses".
- [agent Sep 10] Hint: stage 2 you already have, stage 1 is what each call uses up.
- Solution:
  - [his] "To find the distribution … we do the same thing", equally likely distinct sequences, then the two-step list.
  - Step 1: [Sep 15] general partially marginalized table. [his] head argument for 0…0 in three steps, the mixed case, the display.
  - Step 2: [Sep 15] general fully marginalized table. [his] equal probabilities, so summing is counting. [his] the count is $\binom{n}{s}$, then the formula. [Sep 15] zero outside 0 to n.
  - [his] "It's a bit uglier than the Binomial, but the same R tricks work."
  - [agent Sep 10] Rows come out zero on their own: the falling product hits 0 (3×2×1×0).
  - [his formula; Sep 15 callout] Factorial notation, collapsed.
  - The Two-Call Table: [Sep 15] the $n=2$ tables. [agent Sep 10] "Every factor that had a repeat in it fell by one…"
## Using R
- [his] What `dhyper` and `rhyper` do, then the code.
- Figure: exact hypergeometric for n=100, m=1000, with simulated bars and dots. Directly under it, [agent Oct]: the simulated counts follow the calculated distribution.
## These Worked Out
- [his, Lecture 3 2024, restored Oct 9] Formulas rarely work out like this. The fallbacks are simulation and approximation.
## Why It's Important to Think About This
- [his, same source; forward reference fixed Oct 11] Overcoverage is benign, and the list of three hard cases.

Lost since your deck: [his] the card warm-up (deleted Sep 10 by an agent) and [his] **The Hypergeometric Distribution** section (deleted Sep 15). The second was the parallel of the with-replacement chapter's Binomial section: a three-θ figure, the name, and the point that it depends on $m$ and $m_1$.

## 2. Proposed structure (parallel to the with-replacement chapter; order from your Oct 6 outline B)

# ~~Review: Sampling with Replacement~~ **+ Sampling without Replacement** (keeps the chapter anchor). Parallels the with-replacement opening.
- [his, dictated] The two stages, numbered list. Keep.
- **+ [new]** The cards, in the past tense: swapping a card for one of the same colour is another call that sounds the same (stage 1), and reordering the cards is another response sequence with the same sum (stage 2). Replaces the COPY card paragraphs with one sentence each.
- [Sep 15] "Now we sample without replacement: we can't call the same person twice." Keep.
- [Sep 15] "Which step changes? What stays the same?" Keep, ~~"Think about it."~~
- ~~Three-calls sentence, both COPY tables, multipliers, cards paragraphs, $n$-call formulas, binomial coefficient, Check with R and `dbinom` cell, "Both steps…"~~ These repeat the last chapter and are already in the book.
- **The transition must carry this:** we did it in two stages, and on the cards each stage is a move; now people get used up, so which move does that break?

## ~~Sampling without Replacement: Two Exercises~~ (heading and imperative cut; its answer sentence moves to the next section)

## **+ Two Calls to A Small Population** (activity). Parallels both one-call sections and "Two Calls to A Small Population".
- **+ [new]** One line: the first call is unchanged because nobody is used up yet, so $Y_1$ is still 2/4 and 2/4. This stands in for both one-call sections.
- **+ [new]** Card box: Rush, Mitt, Al and Newt. Draw, don't put back, draw again, and list the pairs.
- **+ [new] Figure:** the with-replacement chapter's sixteen-row table in the same colours, with the four call-someone-twice rows at 0 and the rest at 1/12. **+ [new]** Directly under it: sums 2/12, 8/12, 2/12.
- **move** [Sep 15] The answer goes here: the probability column changed and the second step didn't. Adapt it to point at this table.

## Three Calls ~~from Ten People~~ **+ to A Large Population** (activity). Parallels "Three Calls to A Large Population".
- ~~[Sep 15] the "Deal three cards… hypergeometric" intro~~. The naming moves to the general section.
- [Sep 15] Exercise "Three Calls", with your own counts and your own cards. Keep, including its anchor.
- [Sep 15] Solution. Keep.
### Checking Your Answer (**+** heading). Parallels "Checking Your Answer".
- [Sep 15] The `dhyper` cell. Its paragraph is **rewritten** because it points to the review cell, which is cut.

## ~~Generalize Your Answer~~ **+ $n$ Calls to A Large Population**. Parallels "$n$ Calls to A Large Population". See Decision 1.
- [his] "To find the distribution…" and the two-step list.
- ### Step 1. Partial Marginalization: [his] the head argument and display, after [Sep 15] the table.
- ### Step 2. Full Marginalization: [Sep 15] the table, then [his] count times the shared probability and the formula.
- **+ [new]** "It's called the *hypergeometric distribution*." (Moved here from the three-call intro.)
- [agent Sep 10] The zero row that comes out on its own. Keep; outline B item 4 asks for it.
- [his/Sep 15] Factorial callout. Keep.

## **+ The Two-Call Table** (**moved** out of the $n$-call solution). Parallels "Two Calls to A Large Population › Any Number of Voters" and is outline B item 5.
- [Sep 15] The $n=2$ tables. [agent Sep 10] "Every factor that had a repeat fell by one." **+ [new]** One line: this is the table the next chapter draws. Move HW4's anchor here; this is what its link text describes.

## Using R. Parallels "Using R".
- **move** [his] "A bit uglier than the Binomial, but the same R tricks work" opens the section. [his] Rest of the section kept, and the figure discussion stays directly under the figure.

## **+ The Hypergeometric Distribution**. Parallels "The Binomial Distribution". See Decision 2.
## **+ Getting the Same Picture by Calling People**. Parallels the section of the same name. See Decision 3.
## These Worked Out [his]. Keep. No parallel; it closes both chapters.
## Why It's Important to Think About This [his]. Keep.

## 3. Decisions

1. **The $n$-call generalization.** (a) Keep it as exercise, hint and solution, the way the with-replacement chapter has it now. (b) Make it worked text that the students watch, as your outline B item 4 says ("you generalize"); the exercise box goes. **Recommend (b).** The with-replacement chapter would then need the same change, from its outline A item 4.
2. **The Hypergeometric Distribution section.** (a) Restore your deck's section: the three-θ figure (n=100, m=200) with the formula beside it, then the name and the sum-of-responses paragraph. Drop its "looks like the Binomial" and "depends on $m$ and $m_1$" paragraphs, because the Bootstrap chapter now carries both. (b) No section; the one naming sentence in the $n$-call section is enough. **Recommend (a)**, to keep the two chapters parallel.
3. **Calling-people simulation.** (a) Add the with-replacement pipeline with `replace=FALSE`, run on the Georgia population, with the hypergeometric curve drawn over it. (b) Skip it, because the `rhyper` bars in Using R already show simulation matching the formula. **Recommend (b)**, since you said this chapter can be a little faster.
