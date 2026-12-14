# Project brief: reading room pilot

## Goal

Open a shared reading room on the second floor for a pilot of 12 weeks. At the end of the pilot, the team decides if the room stays open.

## Scope

| Item | In the pilot | Owner |
|---|---|---|
| Room 2.14 with 24 seats | Yes | Facilities |
| Booking by the hour | Yes | Library desk |
| Opening on weekends | No | To be decided after the pilot |
| A second room | No | Not planned |

## Tasks

- [x] Agree on the room with Facilities
- [x] Write the house rules
- [ ] Order 24 desk lamps
- [ ] Set up the booking calendar
- [ ] Print the door sign

## Cost

The monthly cost $C$ for $n$ seats has a fixed part $F$ and a part $v$ for each seat:

$$
C = F + n \cdot v
$$

With $F = 900$ and $v = 35$, the 24 seats of the pilot cost $900 + 24 \cdot 35 = 1740$ each month. All amounts are in euros.

## Timeline

![Three phases of the pilot: set up, open, review](images/timeline.png)

```mermaid
flowchart LR
  setup[Set up: weeks 1 to 2] --> open[Open: weeks 3 to 10]
  open --> review[Review: weeks 11 to 12]
  review --> decision{Keep the room?}
  decision -- Yes --> permanent[Make it permanent]
  decision -- No --> close[Close and report]
```

## Measures

The pilot is a success if these two numbers hold in weeks 3 to 10:

1. A minimum of 60% of the seat hours are booked.
2. Fewer than 5% of the bookings are not used.
