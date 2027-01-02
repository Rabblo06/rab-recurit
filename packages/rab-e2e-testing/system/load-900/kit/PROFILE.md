# One real Crewflow user (profile)

Source: there are no production logs (the test production was dropped), so this profile is built from the apps' own
polling code, the screens' request lists and assumed think times. The polling intervals are facts from the code; the
session lengths and click rates are assumptions.

| Who | Share of people | What their screen does (from the code) | Assumed |
|---|---|---|---|
| Staff, phone app | 80 % | Open app: `auth/me`, `offers/mine?scope=all`, `attendance/me/active`, `notifications/unread-count` (together). While on screen: every 30 s ±20 % `offers/mine?scope=current` + `attendance/me/active` (`app_shell.dart` reconcile), every 60 s `notifications/unread-count`. Polls stop when the app is in the background. | 1.5–4 min on screen per visit; 30 % open history, 30 % open the notification list |
| Manager, web console | 20 % | Open dashboard (`UpNext.tsx`): 8 requests together. While the tab is visible: offers every 30 s, shifts / requests / payroll every 60 s, bell every 60 s. | 2–5 clicks to another screen, 20–60 s apart |

**Summary:** one person with Crewflow open makes about **0.09–0.10 requests a second** (one every ~10 s, ~5.5 a
minute). Reads only in this test: about 56 % of the requests are the staff app's two 30-second polls.

**Writes:** left out. The seeded data has no open offers or shifts to clock in to, and clock-in / accept would send
pushes and emails. So the result is for read traffic; writes are a caveat in the report.

## Calibration

Per-user rate: profile **0.0923 req/s**, k6 **0.1034 req/s** (+12.0%) within ±15%.

| endpoint | profile | k6 | diff (pts) | |
|---|---:|---:|---:|---|
| `GET /offers/mine` | 28.0% | 23.8% | -4.3 | ⚠ |
| `GET /attendance/me/active` | 28.0% | 23.8% | -4.3 | ⚠ |
| `GET /notifications/unread-count` | 15.4% | 13.8% | -1.7 | ok |
| `GET /offers` | 6.9% | 8.3% | +1.5 | ok |
| `GET /auth/me` | 6.6% | 7.7% | +1.1 | ok |
| `GET /shifts` | 2.9% | 5.1% | +2.1 | ok |
| others | 11.2% | 13.3% | +2.1 | ok |

The two staff polls are 4 points under the profile because a 30-user, 4-minute run only holds about six managers and
each of their visits is request-heavy. The per-user rate is what the user count rests on, and it is within tolerance.
