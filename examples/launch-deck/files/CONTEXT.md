# Context for assistants

## Purpose

Four slides for the meeting that approves the reading room pilot. The speaker has ten minutes.

## Structure

- `index.html` is the entry. It is a deck: each `section` child of `body` is one slide, in order.
- The slide size is 1280 by 720 pixels. The `meta` element `portable-artifact-slide-size` gives it.
- Each slide has an `id`: `title`, `why`, `plan`, `next`.
- The speaker notes of a slide are in its `aside` element with the attribute `data-notes`.
- All styles are in the one `style` element. The deck has no script.

## Rules

- Keep each `id`. A new slide gets a new `id` that no other slide has.
- Put only `section` elements in `body`. The host supplies the navigation.
- Keep the text of a slide short. Put the details in the speaker notes.
- Use no file from a different site: no fonts, no images, no scripts.
- The numbers of the pilot (seats, weeks, phases, measures and the monthly cost) come from the project brief. The cost of the lamps comes from the budget. The survey numbers come from the November survey. Change a number in its source first.
