# Problem list {#latest}

One-sample only. Variants of the same problem are grouped. Verbatim text follows the list.

## Scaled / shrunk sum: bias, se, and what it does to coverage

- `midterm1/23MidtermQTM220Solution.tex P3` — $\tilde Y=\frac{1}{n-2}\sum Y_i$ — E, bias, Var, then which panel is it — **solution: your full algebra**
- `exams/practice-midterm-2.qmd P2` — $\tilde Y_k$ for $k=2$ and $k=\sqrt n$ — 6 sketches, coverage by eye — **solution: yes**
- `exams/practice-final.qmd P2` — coworker divides by $n+10$, then loves $n+100$ — **solution: yes**

## Is this reported interval actually calibrated?

- `midterm1/23MidtermQTM220Solution.tex P4` — Georgia poll, $[.59,.61]$, one question, hint gives $\Var[Y]=p(1-p)$ — **solution: yes**
- `exams/midterm-1.qmd P4` — Georgia poll, $[.58,.62]$, plus a sample-size part — **solution: Part A only**

## Where independence enters $\sigma^2/n$

- `exams/practice-midterm-1.qmd P2` — call one person $n$ times — which line of the derivation breaks — **solution: yes**

## Sampling without replacement

- `exams/practice-midterm-1.qmd P3` — brewer, 100 of a million bottles, 3 bad — confident it's over 2%? — **solution: yes (Part B retired by you)**
- `exams/midterm-1.qmd P2` — friend uses hypergeometric width after sampling with replacement — **solution: no**

## Formal bootstrap

- `exams/midterm-1.qmd P5` — conditional distribution of $\hat\theta^\star$ given the sample — **solution: no**

## Quiz-sized, no solutions written

- `quizzes/Quiz1.qmd Q1` — estimand vs estimator vs estimate — **solution: no**
- `quizzes/Quiz1.qmd Q2` — data distribution vs sampling distribution of the mean — **solution: no**
- `quizzes/Quiz2.qmd Q1` — what a 95% interval does and doesn't mean — **solution: no**
- `quizzes/Quiz2.qmd Q2` — constant rule and linearity, with distractors — **solution: no**


---

# Verbatim


## $\tilde Y=\frac{1}{n-2}\sum Y_i$ — E, bias, Var, then which panel is it

`midterm1/23MidtermQTM220Solution.tex P3`

\section*{Problem 3}

 Suppose you have a sample $Y_1, Y_2, \ldots, Y_n$ drawn with replacement from a population with mean $\mu$ and standard deviation $\sigma$. 
 
 
 Consider the following estimator for $\mu$: $\tilde{Y} = \frac{1}{n-2} \sum_{i=1}^n Y_i$.

 \subsection*{Part a} 
 What is $E[\tilde{Y}]$?

\begin{answer}
 \begin{align*}
 E\qty[\tilde{Y}] &= E\qty[ \frac{1}{n-2} \sum_{i=1}^n Y_i] \\
 &= \frac{1}{n-2} E\qty[ \sum_{i=1}^n Y_i]\\
 &= \frac{1}{n-2} \qty(\sum_{i=1}^n E[Y_i])\\
 &=\frac{1}{n-2} \qty(\sum_{i=1}^n \mu )\\
 &=\frac{1}{n-2} n\mu \\
 &= \frac{n}{n-2}\mu
 \end{align*}
\vspace{2in}
\end{answer}

\subsection*{Part b} 
What is the estimator's bias, $E[\tilde{Y}] - \mu$?

\begin{answer}
 \begin{align*}
 E[\tilde{Y} - \mu] &= \frac{n}{n-2}\mu - \mu \\
 &= \qty(\frac{n}{n-2} - 1)\mu \\
 &= \qty(\frac{n}{n-2} - \frac{n-2}{n-2})\mu \\
 &= \frac{2}{n-2}\mu
  \\\end{align*}
\vspace{2in}
 \end{answer}

 \subsection*{Part c}
 Showing your work, calculate $Var[\tilde{Y}]$.

\begin{answer}
 \begin{align*}
 V[\tilde{Y}] &= V[ \frac{1}{n-2} \displaystyle \sum_{i=1}^n Y_i] \\
 &= \frac{1}{(n-2)^2} V[ \sum_{i=1}^n Y_i]\\
 &= \frac{1}{(n-2)^2} \qty(\sum_{i=1}^n V[Y_i])\\
 &=\frac{1}{(n-2)^2} \qty(\sum_{i=1}^n \sigma^2 )\\
 &=\frac{1}{(n-2)^2} n\sigma^2 \\
 &= \frac{n\sigma^2}{(n-2)^2}
\vspace{2in}
\end{align*}
\end{answer}

\subsection*{Part d}
The plot below shows the sampling distributions of three estimators at three sample sizes. 
The vertical line indicates the mean of the sampling distribution. Which of these estimators is
$\tilde{Y}$? Is it a, b, or c?

```{r}
#| echo: false
#| out-width: 6.5in 
#| fig-asp: 1
set.seed(1234)
mu=4
sigma = 1

error = 2*rnorm(100000)
bias = list(a=function(n) 0, b=function(n) 2*mu/(n-2), c=function(n) 2*mu/(40-2))
se = function(n) { sqrt(n*sigma^2 / (n-2)^2) }

plotdata = expand_grid(estimator=names(bias), n=c(10,20,40)) %>%
  pmap(function(estimator, n) {
    thebias = bias[[estimator]](n)
    data.frame(estimator=estimator, n=n, muhat=thebias + error * se(n))
    }) %>% bind_rows() 
summaries = plotdata %>% group_by(n, estimator) %>% summarize(mean=mean(muhat))

breaks = seq(-4, 4, by=2)/2 
signs  = case_when(
  breaks < 0 ~ '-', 
  breaks == 0 ~ '',
  breaks > 0 ~ '+')
offsets = case_when(
  breaks != 0 ~ sprintf('%d', abs(breaks)),
  breaks == 0 ~ '')
labels.abstract = sprintf('μ %s %s', signs, offsets)

ggplot(plotdata) + geom_histogram(aes(x=muhat, y=after_stat(density)), bins=100, alpha=.4) + 
                   geom_vline(aes(xintercept=mean), data=summaries) + 
                   scale_x_continuous(breaks=breaks, labels=labels.abstract, limits=range(breaks)) + 
                   facet_grid(n ~ estimator, labeller=labeller(n=label_both, estimator=label_both)) + 
                   theme_bw() + theme(axis.text.x = element_text(angle = -90, vjust = 0.5, hjust=1)) + 
                   xlab('') + ylab('')
```

\begin{answer}
It's b. $a$ is unbiased and $c$'s bias doesn't decrease with $n$.
\vspace{1in}
\end{answer}

\newpage

## $\tilde Y_k$ for $k=2$ and $k=\sqrt n$ — 6 sketches, coverage by eye

`exams/practice-midterm-2.qmd P2`

# Problem 2

Suppose $Y_1 \ldots Y_n$ are sampled with replacement from a population with mean $\mu=1$ and variance $\sigma^2=1$.
In Midterm 1, we discussed the estimator $\tilde{Y}_k = \frac{1}{n-k} \sum_{i=1}^n Y_i$ for $k=2$. Here, we'll
talk about that case and the case $k=\sqrt{n}$. 

::: {.callout-exercise}
### Part A
For both estimators $\tilde{Y}_2$ and $\tilde{Y}_{\sqrt{n}}$, 
for each of the three sample sizes $n=10$, $n=10^2=100$, and $n=10^4=10,000$, do the following.

1. Calculate the estimator's mean $\E[\tilde{Y}_k]$ and variance $\Var[\tilde{Y}_k]$. 
2. Sketch the estimator's sampling distribution. Label your axes clearly and include $\mu=1$ in your sketch.
3. On top of your sketches, illustrate how you've calculate the coverage probability of the 
      interval estimate $\tilde{Y}_k \pm 1.96 \sqrt{\Var[\tilde{Y}_{k}]}$.
4. Give a rough approximation of this coverage probability. You don't have to do this well---just do it by eye. Is it about 95\%? Is it above 50\%?  That's the kind of precision I'm looking for.

You should have 6 sketches with corresponding means, standard errors, and coverage probabilities. That's more than we'd ask for on the real exam. If you get the idea and want to save time by skipping the $n=10^2$ case, that's fine.
:::

::: {.callout-solution}
Let's start by considering the general case, with arbitrary $\mu$, $\sigma$, and $k$. 
We'll calculate the mean.

$$
 \begin{aligned}
 \E[\tilde{Y}_k] &= \frac{1}{n-k}\sum_{i=1}^n \E[Y_i] = \frac{n}{n-k}\mu = \cb*{\frac{n-k}{n-k} + \frac{k}{n-k}} \mu = \cb*{1+\frac{k}{n-k}}\mu.
 \end{aligned}
$$
so the bias is 

$$
\begin{aligned}
 \E[\tilde{Y}_k] - \mu &= \frac{k}{n-k} \mu.
\end{aligned}
$$


And the variance and resulting standard error.
$$
\begin{aligned}
 V[\tilde{Y}_k] &= V[ \frac{1}{n-k} \displaystyle \sum_{i=1}^n Y_i] \\
 &= \frac{1}{(n-k)^2} V[ \sum_{i=1}^n Y_i]\\
 &= \frac{1}{(n-k)^2} \p*{\sum_{i=1}^n V[Y_i]}\\
 &=\frac{1}{(n-k)^2} \p*{\sum_{i=1}^n \sigma^2 }\\
 &=\frac{1}{(n-k)^2} n\sigma^2 \\
 &= \frac{n\sigma^2}{(n-k)^2} 
\end{aligned}
$$
so its square root, the estimator's standard error, is
$$
\begin{aligned}
\text{se} = \sigma \sqrt{\frac{n}{(n-k)^2}}.
\end{aligned}
$$
Specializing to the case $\mu=\sigma=1$ we're considering, we get a mean of 
$1 + 2/(n-2)$ and standard error of $\sqrt{n/(n-2)^2}$ for $\tilde{Y}_2$ and
a mean of $1 + \sqrt{n}/(n-\sqrt{n})=1+1/(\sqrt{n}-1)$ and standard error of
$\sqrt{n/(n-\sqrt{n})^2}=1/(\sqrt{n}-1)$ for $\tilde{Y}_{\sqrt{n}}$.

Now let's draw some pictures. I'll do it with code, so they'll be a bit more precise than what I'd expect on an exam. We'll have $k=2$ on the left and $k=\sqrt{n}$ on the right, with sample size increasing as we go downward. I'm scaling the $x$-axis so the sampling distributions all look about the same size---the spacing between the ticks is $1/\sqrt{n}$.

I've drawn a normal approximation to the estimator's sampling distribution in gray. 
The blue line is $\E[\tilde Y]$ and the green line is $\mu=1$. The dotted blue lines indicate $\E[\tilde Y] \pm 1.96\sigma_n$. 95\% of the sampling distribution is between them. And if we draw arms of length $1.96\sigma_n$ on a point estimate $\hat\mu$ drawn from this sampling distribution, we'll get an interval covering $\mu$ if and only if arms of the same length drawn around $\mu$ touch the point estimate $\hat\mu$ --- i.e., if they're within the range $\mu \pm 1.96\sigma_n$ where we've colored the sampling distribution yellow. Thus, the coverage probability is the area we've colored yellow---the mass of the sampling distribution that's in this range. 

For $k=2$, this coverage probability is well above 50\% but less than 95\% at $n=10$ and gets closer to 95\% as $n$ increases (and therefore bias decreases). For $k=\sqrt{n}$ we get essentially the same coverage probability as $n$ increases because $\text{bias}/{se} = \{ 1/(\sqrt{n}-1) \} / \{ 1/(\sqrt{n}-1) \} = 1$ for all $n$. This is a bit worse than the coverage probability for $k=2$ at $n=10$ because $\sqrt{10} \approx 3>2$, but still closer to 95\% than
to 50\%.


```{r}
#| label: plot-scaling-comparison
#| echo: false
#| warning: false
#| out-height: 6in
#| fig-ncol: 2
#| fig-nrow: 3
#| fig-alt:
#|   - "Sampling distribution of the estimator with k equal to 2 at n equal to 10; the blue mean is right of the green target and the yellow coverage region contains substantially less than 95 percent of the distribution."
#|   - "Sampling distribution of the estimator with k equal to square root of n at n equal to 10; bias equals one standard error and the yellow coverage region contains less than 95 percent."
#|   - "Estimator with k equal to 2 at n equal to 100; the blue mean is closer to the green target and the yellow coverage region contains nearly 95 percent."
#|   - "Estimator with k equal to square root of n at n equal to 100; bias remains one standard error and the yellow coverage fraction is unchanged."
#|   - "Estimator with k equal to 2 at n equal to 10,000; the blue mean nearly coincides with the green target and yellow coverage is about 95 percent."
#|   - "Estimator with k equal to square root of n at n equal to 10,000; bias remains one standard error and the yellow coverage fraction is unchanged."

set.seed(1234)
mu=1
sigma = 1

error = rnorm(100000)
bias = function(n,k) { k*mu/(n-k) }
se = function(n,k) { sqrt(n*sigma^2 / (n-k)^2) }

theplot=function(n,k) {
    thek = if(k=='two') { 2 } else { sqrt(n) }
    breaks = mu + seq(-5,5, by=1)*se(n,thek)
    x      = mu + seq(-5,5, by=.01)*se(n,thek)
    labels.abstract = case_when(
      breaks == mu ~ 'mu',
      breaks == mu + se(n,thek) ~ 'mu + se',
      breaks == mu - se(n,thek) ~ 'mu - se',
      breaks > mu ~ sprintf('mu + %s se', abs(round((breaks-mu)/se(n,thek)))),
      breaks < mu ~ sprintf('mu - %s se', abs(round((breaks-mu)/se(n,thek)))))
    xin = x[mu - 1.96*se(n,thek) <= x & x <= mu + 1.96*se(n,thek)]
  p = ggplot() + 
    geom_area(aes(x=x, y=dnorm(x, mean=mu+bias(n,thek), sd=se(n,thek))), alpha=.1) +
    geom_area(aes(x=xin, y=dnorm(xin, mean=mu+bias(n,thek), sd=se(n,thek))), alpha=.2, fill='yellow') +
    geom_vline(aes(xintercept=mu+bias(n,thek)), color='blue') +
    geom_vline(aes(xintercept=mu+bias(n,thek)+c(-2,2)*se(n,thek)), linetype='dotted', color='blue') + 
    geom_vline(aes(xintercept=mu), color='green') +
    scale_x_continuous(breaks=breaks, limits=range(breaks), labels=labels.abstract) +
    scale_y_continuous(limits=c(0, dnorm(0, sd=se(n,2)))) + 
    theme(axis.text.x=element_text(angle=60)) +
    xlab('') + ylab('') 
  p
}




theplot(10^1,'two')
theplot(10^1,'sqrtn')
theplot(10^2,'two')
theplot(10^2,'sqrtn')
theplot(10^4,'two')
theplot(10^4,'sqrtn')
```

:::

## coworker divides by $n+10$, then loves $n+100$

`exams/practice-final.qmd P2`

# Problem 2

You have a sample $Y_1,Y_2...,Y_n$ drawn with replacement from a population with mean $\mu$ and standard deviation $\sigma$.
The usual estimate for $\mu$ is the sample mean $\bar{Y}_0 = \frac{1}{n}\sum_{i=1}^n Y_i$. But one of your coworkers has a clever idea to reduce variance---instead of dividing by $n$, they divide by $n+10$. This is their estimator: $\bar{Y}_{10} = \frac{1}{n+10}\sum_{i=1}^n Y_i$. You try to convince them it's a bad idea by being a bit hyperbolic---you argue that if that's a good idea, then why not divide by $n+100$? They, unfortunately, *love* this idea.  You now have to explain why this is a bad idea. **There are some plots in Appendix @sec-appendix-plots that may help.**

Your coworker has calculated formulas for the bias and standard deviation of the 'divide by $n+k$ estimator' $\bar{Y}_k=\frac{1}{n+k}\sum_{i=1}^n Y_i$.
$$
\begin{aligned}
\E[\bar{Y}_k] - \mu &= -\frac{k}{n+k}\mu \\
\sd[\bar{Y}_k] &= \frac{\sigma}{\sqrt{n}} \times \frac{n}{n+k}.
\end{aligned}
$$

::: {.callout-note collapse="true"}
### Formula Derivation. Optional Reading.
$$
\begin{aligned}
 \E\sb*{\bar{Y}_k} - \mu 
 &= \E\sb*{\frac{n}{n+k}\bar Y_0} - \mu \\
 &= \frac{n}{n+k}\E[\bar Y_0] - \mu \\
 &=\frac{n}{n+k}\mu - \mu \\
 &= \p*{\frac{n}{n+k} - 1}\mu \\
 &= \p*{\frac{n}{n+k} - \frac{n+k}{n+k}}\mu \\
 &= -\frac{k}{n+k}\mu \\
 & \\
\Var\sb*{\bar{Y}_k} 
 &= \Var\sb*{\frac{n}{n+k} \bar {Y}_0} \\
 &= \p*{\frac{n}{n+k}}^2 V[\bar{Y}_0] \\
 &= \frac{n^2}{(n+k)^2} \frac{\sigma^2}{n} \\
 &= \frac{ n\sigma^2}{(n+k)^2}=\frac{\sigma^2}{n} \times \frac{n^2}{(n+k)^2}
 \end{aligned}
$$
:::

And they've drawn the sampling distribution of [$\bar{Y}_0$]{.pollb}, [$\bar{Y}_{10}$]{.pollc}, and [$\bar{Y}_{100}$]{.polld} (top, middle, and bottom rows respectively) for sample sizes $n=100$ and $n=10,000$ (left and right columns respectively) *for $\mu=0$ and $\sigma=1$*. The solid line is the estimator's expected value $\E[\bar{Y}_k]$, 
the dashed lines are $\E[\bar Y_k] \pm \sd[\bar Y_k]$, and the dotted lines are $\E[\bar Y_k] \pm 2 \sd[\bar Y_k]$.
```{r manynormals}
#| layout-nrow: 3
#| layout-ncol: 2
#| fig-width: 6
 
x = seq(-2,2,by=.001)
se = function(n,k){1/sqrt(n) * n/(n+k)}

color = function(k) { 
  if(k==0) pollb else if(k==10) pollc else polld 
}
plot.normals = function(mu, n, k) {
  plots = map(k, function(k) {
    the.se   = se(n,k)
    the.bias = -(mu*k/sqrt(n+k)) * the.se
    list(
      geom_area(aes(x=x, y=dnorm(x, mean=mu+the.bias, sd=the.se)), fill=color(k), color=color(k), alpha=.1), 
      geom_vline(aes(xintercept=mu+the.bias + c(-2,2)*the.se), color=color(k), linetype='dotted', alpha=.7),
      geom_vline(aes(xintercept=mu+the.bias + c(-1,1)*the.se),  color=color(k), linetype='dashed', alpha=.7),
      geom_vline(aes(xintercept=mu+the.bias), color=color(k), linetype='solid', alpha=.7)
    )
  }) |> list_c()
  ggplot() + plots + xlab('') + ylab('') + guides(fill='none', color='none')
}

mu = 0
scale.100 = scale_x_continuous(breaks=mu+seq(-.5, .5, by=1/10), limits=mu+c(-.5,.5)) 
scale.10000 = scale_x_continuous(breaks=mu+seq(-5/100, 5/100, by=1/100), limits=mu+c(-5/100,5/100)) 
plot.normals(mu,n=100,k=0)  + scale.100
plot.normals(mu,n=10000,k=0) + scale.10000
plot.normals(mu,n=100,k=10) + scale.100
plot.normals(mu,n=10000,k=10) + scale.10000
plot.normals(mu,n=100,k=100) + scale.100
plot.normals(mu,n=10000,k=100) + scale.10000
```

On the basis of those drawings, your coworker proposes using $\bar{Y}_{100}$ to estimate $\mu$.

::: {#exr-2a .callout-exercise}
Suppose your sample size is $n=100$. Explain why your coworker's original proposal to use $\bar Y_{10}$ and
your hyperbolic suggestion to use $\bar Y_{100}$ are *appears*, from the drawings, to be a way to increase precision without increasing bias. 
To explain why this is misleading, describe what happens in the case that $\mu=11/10$ and $\sigma=1$ by doing the following.

- Modifying the drawings to show the sampling distributions in this new case.
- Stating an approximation to the coverage of each of the confidence intervals $\bar{Y}_{k} \pm 1.96\ \text{se}$ for $k=0$, $k=10$, and $k=100$.
  
*Tip*. You can 'change the location' of the distributions in the drawing above by changing the labels on the x-axis.
:::

::: {.callout-solution}
Before getting into the solution, let's think about what this estimator is doing.
It's a weighted average of of the sample mean and zero with weight $n/(n+k)$ on the sample mean. 
We talked about these in the homework before our first midterm; we can think of this as adding 
$k$ fake observations $Y_{n+1} \ldots Y_{n+k}$ to our sample, all of which are zero. 

$$
\bar Y_{k} =  \frac{n}{n+k} \bar Y_0 + \frac{k}{n+k} \times 0  
$$
We call these *shrinkage estimators* because they take the sample mean and shrink it toward zero. 
The bias of $\bar Y_{k}$ is proportional to $\mu$.  When $\mu=0$, as it is for the plots above, there no bias. But if it's not zero, there is bias. What we pay for an estimator that's more precise *when we're estimating zero* is *bias toward zero* when we're not. 

**Drawing**.
To draw what's happening, we don't have to change the shape of the distributions. That shape---the standard deviation---doesn't depend on $\mu$. What does change when we think about the case that $\mu=11/10$ (1.10) are the means. 
$$
\E[\bar Y_k] = \frac{n}{n+k} \E[\bar Y_0] = \frac{n}{n+k} \mu 
= \begin{cases} 
\frac{100}{100} \times \frac{11}{10} = 1.10   & \qfor k=0 \\
\frac{100}{110} \times \frac{11}{10} = 1.00   & \qfor k=10 \\
\frac{100}{200} \times \frac{11}{10} = 0.55   & \qfor k=100
\end{cases}
$$

To change the plots to reflect these new means, we just relabel the $x$-axis to be the numbers that are already there *plus these means*. That way, our distributions are now centered at $\E[Y_k]$ for $\mu=11/10$ instead of at $0$, but the shape is unchanged. 

Where we'd draw in the target, of course, has also changed. For $\mu=0$, it's right at the center of the distribution.

- For $k=0$, it still is.
- For $k=10$, it's 1 grid line to the right of the distribution's center. 
  - That's just a little more than 1 standard deviation away. 
  - That means *coverage should be about 85%*.
- For $k=100$, it's 5.5 grid lines to the right of the distribution's center. 
  - That's just off the plot. Many, many standard deviations away. 
  - That means *coverage should be about 0%*.

**Coverage.**
Those approximations to coverage are fine for the purposes of answering this question.
But for the next one, it's useful to have a formula for what matters for inference: the bias/standard deviation ratio. 
$$
\begin{aligned}
\frac{\E[\bar Y_k] - \mu}{\sd[\bar Y_k]} 
&= \frac{-\frac{k}{n+k}\mu}{\frac{\sigma}{\sqrt{n}} \times \frac{n}{n+k}} \\
&= -\frac{k\mu}{n} \times \frac{\sqrt{n}}{\sigma} \\
&= -\frac{\mu}{\sigma} \times \frac{k}{\sqrt{n}} \\
&= \begin{cases}
  -\frac{11}{10} \times \frac{0}{10} = 0 & \qfor k=0 \\
  -\frac{11}{10} \times \frac{10}{10} = -1.1 & \qfor k=10 \\
  -\frac{11}{10} \times \frac{100}{10} = -11 & \qfor  k=100 \\
\end{cases}
\end{aligned}
$$

To get more precise coverage numbers, we can look these ratios up in @fig-coverage.
A ratio of 1.1 is about 80% coverage. A ratio of 11 is way off the chart, but we're clearly at essentially zero coverage---at a ratio of $5$, at the chart's edge, we're basically at zero.
:::

::: {#exr-2b .callout-exercise}
This coworker isn't going anywhere. Next time, it might be better to bite your tongue and save time. If your sample size was $n=10,000$, maybe your coworker's idea to use $\tilde Y_{10}$ really wasn't creating much of a problem. What would you need to know about $\mu$ and $\sigma$ to guarantee at least 85% coverage?  
:::

::: {.callout-solution}
For 85% coverage, we need the magnitude of $\abs{\text{bias}}/\text{sd}$ to be less than 1. That ratio was
calculated in the last exercise's solution: n abstract terms, it's $(\abs{\mu}/\sigma) \times (k/\sqrt{n})$. In this
example, $k/\sqrt{n}=10/\sqrt{10,000}=10/100=1/10$, so 
$$
1 \ge \frac{\abs{\text{bias}}}{\text{sd}} = \frac{\abs{\mu}}{\sigma} \times \frac{1}{10} \qif \abs{\mu} \le 10\sigma. 
$$

*Interpretation*.
We want to know if it matters that our coworker wants to include 10 'fake observations' of zero with out 10,000 real ones.
That's a tiny fraction of fake observations in the 10,010 observations (real and fake) that they'd be averaging. It won't cause much loss of coverage unless those fake observations are extremely far from the actual value of $\mu$. But what 'extremely far' means is measured in 'standard deviation units'---if *all* of our 10,000 real observations are $.01$, zero is infinitely far away in this sense.

:::

::: {#exr-2c .callout-exercise}
Suppose the context for all this is that you are running a poll of 100 registered voters 
to find out whether they intend to vote for the candidate from [Party 0]{.groupa} or [Party 1]{.groupb}.
Elections are always pretty close, so you can assume that the proportion registered voters who intend to vote for Party 1 
is between .4 and .6. Approximately how much coverage does using the interval estimator $\bar{Y}_{k} \pm 1.96\ \text{se}$
guarantee you for $k=0$, $k=10$, and $k=100$?
:::

::: {.callout-solution}
The key observation here is that in a population of binary outcomes with mean $\mu$, the standard deviation is a function of $\mu$: $\sigma=\sqrt{\mu(1-\mu)}$. As a result, so is the the bias/standard deviation ratio.
$$
\frac{\abs{\text{bias}}}{\text{sd}}=\frac{\mu}{\sigma} \times \frac{k}{\sqrt{n}} = \frac{\mu}{\sqrt{\mu (1-\mu)}} \times \frac{k}{10}.
$$
To see how big this can get for $\mu \in [.4,.6]$, and therefore how bad our coverage can be, 
we can look at @fig-thetaratio, a plot of $x/\sqrt{x(1-x)}$ in the appendix. This
ratio is largest at $\mu=.6$, which is intuitive; shrinkage toward zero creates the biggest problem when the proportion we're estimating is furthest from zero. And at $\mu=.6$, it's roughly $1.2$. That's close enough to $\mu/\sigma = (11/10) / 1 = 11/10$,
which we considered in @exr-2a, that its implications for coverage should be roughly the same. 

- For $k=0$, we're just talking about the mean. No bias. 95% coverage.
- For $k=10$, our bias/sd ratio is 1.2. From @fig-coverage, we can see that's about 80% coverage. 
- For $k=100$, our bias/sd ratio is 12. We don't need to look at anything. That's virtually 0 coverage.


*Things to Remember.*

1. Be careful with evidence from simulations. Consider the 
possibility that there's something special about the way
the data is being simulated that makes the estimator
look good. 

2. When you do identify a potential problem with an estimator, 
try to keep it in perspective. Think about what information you
have that you can use to understand whether it's a big or small
problem. Sometimes just thinking about the kind of data you're 
working with, e.g. binary data as in this last exercise. tells you a lot.

:::

## Georgia poll, $[.59,.61]$, one question, hint gives $\Var[Y]=p(1-p)$

`midterm1/23MidtermQTM220Solution.tex P4`

\section*{Problem 4}

Suppose a friend has polled 100 of Georgia's registered voters
about their intention to vote in the 2024 election. The interval
estimate they report for turnout is [.59,.61]. 
Could this interval estimate have 95\% coverage?
Explain your answer. \emph{Hint. If $Y$ is a binary random variable
that takes on the value 1 with probability $p$ (and 0 with probability $1-p$), $\Var[Y]=p(1-p)$.}


\begin{answer}
No. The standard error of the mean of $100$ binary random variables
 $Y_i$ with $\E Y_i=p$ is $\sqrt{p(1-p)/100}$. Because we know that $p\approx 6/10$, this is roughly $(6/10)(4/10)/100=\sqrt{24}/100 \approx 5/100$. 
 As a result, a 95\% confidence interval should have a width of roughly
 $2 \times 1.96 \times 5/100 \approx 20/100=.2$. The width of their interval is 
 $1/10$ of this.
\vspace{2in}
 \end{answer}

## Georgia poll, $[.58,.62]$, plus a sample-size part

`exams/midterm-1.qmd P4`

# Problem 4

Suppose a friend has polled 100 of Georgia's registered voters
about their intention to vote in the 2024 election. They conducted
this poll by sampling with replacement from the population
of all of Georgia's registered voters. And they report 
what they say is a 95\% confidence interval for turnout: $[.58,.62]$. 

::: {.callout-exercise}
### Part A
Has your friend calibrated their interval estimate correctly, i.e., are they really using an interval estimator that has 95% coverage?
Say yes or no, then explain your answer.
:::

::: {.callout-solution}
No. The standard error of the mean of $100$ binary random variables
$Y_i$ with $\E[Y_i]=\theta$ is $\sqrt{p(1-p)/100}$. Because we know that $p\approx 6/10$, this is roughly $(6/10)(4/10)/100=\sqrt{24}/100 \approx 5/100$. 
As a result, a 95\% confidence interval should have a width of roughly
$2 \times 1.96 \times 5/100 \approx 20/100=.2$. The width of their interval is 
$1/10$ of this.
:::

::: {.callout-exercise}
### Part B
If they wanted an interval estimate that was accurate to within 1%, 
i.e. an interval of the form $\hat\theta \pm .01$, roughly how many voters should they have polled? 
Choose the closest number from this list: 100, 1000, 10000, 100000. Circle you choice.
::: 

::: {.break-after}
:::

## call one person $n$ times — which line of the derivation breaks

`exams/practice-midterm-1.qmd P2`

## Problem 2
The miracle of random sampling is that we're able to estimate
the mean of a population with a very small sample from that population.
But for that to work, our observations have to be independent---or close to it.
If we observe the incomes $Y_1 \ldots Y_n$ of $n$ people drawn with
replacement from a population with mean income $\mu$ and income standard deviation $\sigma$,
the variance of the sample mean $Y_1 \ldots Y_n$ will be $\sigma^2/n$. Below,
I've shown the calculation.

$$
\begin{aligned}
\Var\sb*{\frac1n\sum_{i=1}^n Y_i} 
&= \E\sb*{ \cb*{ \frac{1}{n}\sum_i Y_i - \E \p*{ \frac{1}{n}\sum_i Y_i } }^2 } && \\
&= \E\sb*{ \cb*{ \frac{1}{n}\sum_i (Y_i - \E Y_i) }^2 }  && \\
&= \E\sb*{ \cb*{ \frac{1}{n}\sum_i Z_i }^2 } && \text{for} \ \ Z_i = Y_i - \E Y_i \\
&= \E\sb*{ \frac{1}{n^2}\sum_i \sum_j Z_i Z_j }  && \\
&= \frac{1}{n^2} \sum_i \sum_j \E Z_i Z_j    && \\ 
&= \frac{1}{n^2} \sum_i \sum_j \begin{cases} \sigma^2 & \text{ when } j=i \\ 0 & \text{ otherwise } \end{cases} \\
&= \frac{1}{n^2} \sum_i \sigma^2 = \frac{1}{n^2} \times n \times \sigma^2 = \frac{\sigma^2}{n}
\end{aligned}
$$

::: {.callout-exercise}
###
Now suppose that you've been lazy, and instead of calling $n$ different people, you've just called
one and reported their income $n$ times. That is, you've got 'a sample of size n', $\tilde Y_1 \ldots \tilde Y_n$,
with $\tilde Y_1=Y_1, \tilde Y_2 = Y_1, \tilde Y_3 = Y_1, \ldots$. What is the variance of the mean of this 'sample',
$\frac1n\sum_{i=1}^n \tilde Y_i$? And if it's not $\sigma^2/n$ like we got for the mean of $Y_1 \ldots Y_n$,
explain---with reference to the calculation above---why it is not. If there's a line or lines where something different happens, say which; say what happens instead; and explain why.
:::
::: {.callout-solution}
The variance of this 'sample mean' is $\sigma^2$.
The problem is in the second to last line. Note that if we replace each instance of $Y_i$ with $\tilde Y_i=Y_1$, then $Z_i=Y_1 - \E Y_1$ for all $i$ and $Z_iZ_j=(Y_1-\E Y_1)^2$ for all $i$ and $j$. This means that $\E Z_i Z_j=\sigma^2$ always instead of only when $i=j$ and, as a result, $\frac{1}{n^2}\sum_i\sum_j \E Z_i Z_j$ is an average of $n^2$ copies of $\sigma^2$ --- one for each pair $(i,j)$. 
:::

## brewer, 100 of a million bottles, 3 bad — confident it's over 2%?

`exams/practice-midterm-1.qmd P3`

# Problem 3


A brewer delivers a batch of a million bottles to its distributor. 
The distributor has recently been getting complaints, so they've instituted a new quality control process to try to ensure that the proportion of bad bottles is 2% or less. They set aside a hundred bottles, drawn without replacement from that million, for testing. And they find that 3 of them---3%---is bad. Having done this, they claim that the batch doesn't meet its standards and refuse to pay. The brewer has called you in to consult. 

::: {.callout-exercise} 
### Part A
The distributor is claiming that, on the basis of their test, they're confident that the 
proportion of bad bottles in the million delivered exceeds 2%. Are you? Explain why 
or why not. 

You'll probably want to use the plots below. These are plots of the
sampling distribution of the sample proportion $\hat\theta=\frac{1}{100}\sum_{i=1}^{100} Y_i$
when $Y_1 \ldots Y_{100}$ are sampled without replacement from a binary population of size 
1 million in which the proportion $\theta$ of 1s is $.02$, $.015$, and $.01$.
:::
::: {.callout-solution}
I am not confident that it exceeds 2%. If the proportion of bad bottles in the million were exactly 2%, and I drew 100 bottles without replacement like this repeatedly, almost 20% of the time I'd get a sample with exactly 3 bad bottles. And over 30% of the time, I'd get a sample with *at least* 3 bad bottles. We can see that in the plot on the left, which shows how frequently the proportion of bad bottles set aside for testing would be 0/100, 1/100, 2/100, ...

*That's enough, but I'd say a bit more if I were actually in this situation. I'd say this.*
Even if it were lower, this would happen pretty often. From the plot in the center, we see that if the proportion of bad bottles in the million were 1.5%, we'd have at least 3 bad bottles in the sample we test about 20% of the time. And from the one on the right, we see that even if the proportion in the million were 1%, we'd see at least 3 bad ones in our test about 10% of the time.
:::

```{r}
#| label: plot-bad-bottle-pmfs
#| layout-ncol: 3
#| fig-width: 3.5
#| fig-cap: 
#|   - "for θ=.02"
#|   - "for θ=.015"
#|   - "for θ=.01"
m = 1000000
n = 100
x=(0:n)/n 

scale = list(scale_x_continuous(limits=c(-.01, .08), breaks=seq(0, .07, by=.02)), 
             scale_y_continuous(limits=c(0, .45)),
             labs(x='', y=''),
             theme(axis.text.x = element_text(angle = 90, vjust = 0.5, hjust=1)))

theta = .02 
pmf = dhyper(x*n, m*theta, m*(1-theta), n)
ggplot() + geom_col(aes(x=x, y=pmf)) + scale  

theta = .015 
pmf = dhyper(x*n, m*theta, m*(1-theta), n)
ggplot() + geom_col(aes(x=x, y=pmf)) + scale  

theta = .01
pmf = dhyper(x*n, m*theta, m*(1-theta), n)
ggplot() + geom_col(aes(x=x, y=pmf)) + scale  
```
