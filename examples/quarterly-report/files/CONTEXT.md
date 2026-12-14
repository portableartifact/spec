# Context for assistants

## Purpose

A quarterly revenue summary for the leadership team. They should be able to read it in under two minutes.

## Structure

- Every figure lives in the JSON block `<script id="data">` in `index.html`. The page draws the tiles and the bars from it.
- Sections, in order: headline tiles, revenue by region, risks to watch.
- The risks section is plain HTML. Each risk is one `<li>` with a title and one sentence.

## Rules

- Change numbers in the JSON block, never in the markup.
- Region revenues must add up to the revenue in the first tile.
- Keep it to one page, with at most three risks.
- No external scripts, fonts, images or network requests.
- Keep both the light and dark colour schemes working.

## Data source

Finance export, final Q3 close. Figures are in USD millions.
