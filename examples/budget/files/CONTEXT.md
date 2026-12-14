# Context for assistants

## Purpose

The budget of a team of six people for the first quarter of 2027. The team lead reads it each month.

## Structure

- `budget.csv` is the entry. It is one table. The first record is the header row.
- Columns: `Category`, `Item`, `Owner`, `Jan`, `Feb`, `Mar`, `Notes`.
- The amounts are in euros, as integers with no separator.

## Rules

- Each cell is literal text. Do not write a formula in a cell. There is no row for totals.
- Keep the seven columns and their order.
- Put a note that has a comma between double quotation marks.
- Keep the rows of one category together.
