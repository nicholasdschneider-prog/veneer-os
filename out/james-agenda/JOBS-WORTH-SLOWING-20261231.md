# Scheduled jobs worth slowing down

Measured over the 7 days to December 31, 2026. All bots together used 8,652 million input tokens. Nothing on this list changes until Nick says so.

| # | Job | Now | Share of all use | Suggested | Saves about | What it risks |
|---|---|---|---|---|---|---|
| 1 | AutoShip sweep, overnight | Every 10 minutes, 7 PM to 6 AM | 8% | Once an hour overnight; daytime stays every 10 minutes | 6–7% | An order placed at night is queued up to an hour later. The warehouse is closed then. A FedEx price comparison that times out overnight would use the normal label |
| 2 | Lippert tracking check (Sage) | 4 times a day | 2% | Twice a day, 11 AM and 7 PM | 1% | Tracking reaches the customer up to 8 hours later |
| 3 | Stalled paid orders check (Sage) | Every hour, 8 AM to 5 PM, weekdays | 3% | 3 times a day, 9 AM, 1 PM and 4 PM | 2% | A stuck order is noticed up to 4 hours later instead of 1 |

**Recommended:** yes to 1 and 3. Leave 2 as it is unless more savings are needed, because it affects customers.

Already done, no decision needed: the Lippert order job now looks for changes before starting a bot. New orders still start it at once.
