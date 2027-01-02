// A made-up note with everything in it that a note can have, and things that
// are nobody else's business: a comment, paths, and links that only work here.
const bars = [[3, 'Sun'], [5, 'Half shade'], [2, 'Shade']]
export const plot = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" width="320" height="180"><rect width="320" height="180" fill="#fff"/>${bars.map(([n, name], at) => `<rect x="${40 + at * 90}" y="${140 - n * 22}" width="60" height="${n * 22}" fill="#4e79a7"/><text x="${70 + at * 90}" y="160" font-size="12" text-anchor="middle" font-family="sans-serif">${name}</text><text x="${70 + at * 90}" y="${134 - n * 22}" font-size="12" text-anchor="middle" font-family="sans-serif">${n}</text>`).join('')}</svg>`
export const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
export const own = ['garden.example-tailnet.ts.net']
export const note = String.raw`---
title: How many beds to dig
author: fleet:0123abcd
session: 9f9f9f
---

# How many beds to dig

<!-- Ask Ada about the west side before sending this. -->

We counted the tomatoes in ten beds last summer. *Half shade did best*, which nobody expected.[^1]

![Bars of tomatoes per plant: 3 in sun, 5 in half shade and 2 in shade](/docs/garden/figures/Beds%20by%20light.svg?token=abc)

With $\hat\mu$ the average of the $n = 10$ beds, the average's standard error is

$$
\widehat{\operatorname{se}}(\hat\mu) = \frac{1}{\sqrt{n}} \sqrt{\frac{1}{n-1} \sum_{i=1}^{n} (Y_i - \hat\mu)^2} \approx 0.4.
$$

| Light | Beds | Tomatoes per plant |
|---|---|---|
| Sun | 4 | 3 |
| Half shade | 4 | 5 |
| Shade | 2 | 2 |

<details>
<summary>How the counting went</summary>

Twice a week, by hand, with a tally like this:

~~~r
mean(beds$tomatoes) # <!-- kept: it is code -->
source("/Users/ada/garden/count.R")
~~~

</details>

## Next {#next}

1. Dig [two more beds](/?project=garden&item=beds) on the north side, as in ${'`'}/Users/ada/garden/plans/north.md${'`'}.
2. Read [how shade was measured](https://example.org/shade) first, then [the start](#next).

<img src="files/corner.png" width="40" alt="The corner where the beds go">

[^1]: The seed packet says "full sun". The whole list is at https://garden.example-tailnet.ts.net/docs/garden/list.html.
`
