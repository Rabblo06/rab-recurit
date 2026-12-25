# Web app speed: baseline (W1)

Measured on `origin/main` at `a0e13423f` (2026-12-22), Vite 6.4.6, `@vitejs/plugin-react` 4, no code change: the W1 PR
only adds the measuring tools below (the analyze build's output files are byte-identical to an ordinary build: same
hashes).

## How to measure

- **Bundle**: `yarn workspace @rab/front analyze` (= `ANALYZE=true vite build && node perf/measure-bundle.mjs`). Writes
  `dist/perf/rab-front/stats.html` (rollup-plugin-visualizer treemap, gzip and brotli sizes), `bundle-graph.json` (every
  chunk with its imports and CSS) and `bundle-report.json`, and prints the tables below. `dist/perf` is outside the
  deployed `dist/packages/rab-front`. Without `ANALYZE=true` the plugins are never loaded.
- **First download** = what `index.html` makes the browser fetch before the app runs: its module script, module preloads
  and stylesheets (the script checks this equals the entry chunk's static import closure). This is what the sign-in page
  loads. **Per route** = the first download plus each lazy chunk (and its static imports and CSS) the route needs.
  Google Fonts (another origin) and images are not counted. gzip is level 9, brotli quality 11, on the built files.
- **Lighthouse**: `perf/lighthouse.mjs` (Lighthouse 13.9.1, pinned, installed outside the workspace; performance category
  only; mobile = Lighthouse's default mobile config with simulated throttling, desktop = `--preset=desktop`; median of 5
  runs by score; the HTTP cache is emptied before every run).
  - `/login` locally: `vite build` + `vite preview` (production build, never the dev server), signed out.
  - `/`, `/shifts`, `/offers`, `/payroll` need a session and a backend: `.github/workflows/perf-web-lighthouse.yaml`
    (non-gating, add-only) boots the live e2e `single` stack (production build served by the edge Worker code on
    issac.localhost, built API, disposable PostgreSQL and Redis), signs in as the seeded synthetic admin and runs the same
    script (`perf/lighthouse-live.sh`). The edge adapter serves files uncompressed, so its transfer sizes are the raw
    sizes: compare CI runs with CI runs, not with the local `/login` numbers.

## Bundle (before)

### First download (sign-in page, before any route chunk)

| part | files | raw KiB | gzip KiB | brotli KiB |
| --- | ---: | ---: | ---: | ---: |
| JS | 1 | 1996.2 | 571.2 | 422.2 |
| CSS | 1 | 292.8 | 51.5 | 41.7 |
| index.html | 1 | 1.1 | 0.6 | 0.4 |
| **JS + CSS** | 2 | **2289.0** | **622.7** | **463.9** |

### Per route: what a cold load of the page downloads (first download + its lazy chunks)

| route | lazy modules | added raw KiB | added gzip KiB | total raw KiB | total gzip KiB |
| --- | --- | ---: | ---: | ---: | ---: |
| /login | (all in the first download) | 0.0 | 0.0 | 2289.0 | 622.7 |
| / (dashboard) | (all in the first download) | 0.0 | 0.0 | 2289.0 | 622.7 |
| /shifts | Shifts | 87.4 | 28.5 | 2376.4 | 651.2 |
| /offers | Offers | 90.0 | 28.2 | 2379.0 | 650.8 |
| /payroll | Payroll | 116.6 | 33.6 | 2405.5 | 656.3 |

### Every chunk (90 files, largest first)

| file | kind | first download | raw KiB | gzip KiB | brotli KiB |
| --- | --- | --- | ---: | ---: | ---: |
| `assets/sidebar-icon-catalogue-CS8FFA64.js` | lazy |  | 2023.6 | 272.4 | 202.5 |
| `assets/index-KZ_2tEjn.js` | entry | yes | 1996.2 | 571.2 | 422.2 |
| `assets/QueueMetricsChart-Bx-eEx6R.js` | lazy |  | 373.7 | 103.1 | 84.4 |
| `assets/index-g4nzCfLm.css` | css | yes | 292.8 | 51.5 | 41.7 |
| `assets/AiSettingsPage-CdP5tqGy.js` | lazy |  | 93.4 | 24.1 | 20.4 |
| `assets/AdminPanelPage-Cm_S6fns.js` | lazy |  | 80.0 | 19.9 | 17.1 |
| `assets/TableToolbar-Gn-LPM89.js` | shared |  | 43.0 | 14.6 | 13.1 |
| `assets/Payroll-CcvjeIJP.js` | lazy |  | 39.8 | 11.2 | 9.9 |
| `assets/VenueOfferPipeline-DdrzRfHm.js` | lazy |  | 34.9 | 11.2 | 10.0 |
| `assets/Users-BOnn--5S.js` | lazy |  | 30.8 | 8.7 | 7.5 |
| `assets/Calendar-BzO6rJPo.js` | lazy |  | 26.1 | 7.3 | 6.5 |
| `assets/MembersPage-BFjj_EHd.js` | lazy |  | 25.1 | 7.4 | 6.6 |
| `assets/SecurityPage-CydixC9q.js` | lazy |  | 24.4 | 7.4 | 6.5 |
| `assets/AiSettingsPage-Cdlhl1Tm.css` | css |  | 23.2 | 4.3 | 3.8 |
| `assets/TableToolbar-DzpUDrzI.css` | css |  | 20.0 | 3.9 | 3.4 |
| `assets/VenueOfferPipeline-BYkktm7J.css` | css |  | 18.4 | 3.7 | 3.3 |
| `assets/InitialManagerPage-C1BHZ93A.js` | lazy |  | 17.6 | 5.6 | 5.0 |
| `assets/MembersPage-CUxZCBPW.css` | css |  | 17.5 | 3.3 | 2.8 |
| `assets/Offers-DuepOwuA.js` | lazy |  | 16.3 | 5.3 | 4.7 |
| `assets/ActivateAccount-D8gqceIY.js` | lazy |  | 14.7 | 5.5 | 4.9 |
| `assets/Shifts-BczAEeWm.js` | lazy |  | 14.6 | 5.2 | 4.6 |
| `assets/AdminPanelPage-D2tEJgew.css` | css |  | 14.3 | 3.0 | 2.6 |
| `assets/RoleObjectSteps-BoLzauwT.js` | lazy |  | 13.3 | 4.1 | 3.7 |
| `assets/ProfilePage-BgTDPahj.js` | lazy |  | 11.5 | 4.0 | 3.5 |
| `assets/RoleEditorLayout-CbmI2AAi.css` | css |  | 10.5 | 2.3 | 2.0 |
| `assets/Payroll-CJH_ivjz.css` | css |  | 9.7 | 2.0 | 1.8 |
| `assets/RoleEditorLayout-CBmE5A-6.js` | lazy |  | 9.3 | 3.9 | 3.4 |
| `assets/RoleEditorMain-B62-6OhT.js` | lazy |  | 9.2 | 3.0 | 2.7 |
| `assets/AcceptInvitation-CuJ_SCqt.js` | lazy |  | 9.1 | 3.3 | 2.9 |
| `assets/SettingsLayout-OUqUrYh5.css` | css |  | 8.9 | 2.1 | 1.7 |
| `assets/AccountPage-DZYDzZW_.js` | lazy |  | 8.2 | 2.8 | 2.5 |
| `assets/CreateWorkspaceScreen-CzfdkSJp.js` | lazy |  | 7.8 | 3.0 | 2.6 |
| `assets/HelpCenter-DtXWEA_S.js` | lazy |  | 6.9 | 2.6 | 2.2 |
| `assets/Reports-BDrQa-em.js` | lazy |  | 6.8 | 2.7 | 2.4 |
| `assets/AuditLog-DOkP99Bm.js` | lazy |  | 6.5 | 2.5 | 2.3 |
| `assets/ActivateAccount-cECXhNxr.css` | css |  | 6.2 | 1.8 | 1.5 |
| `assets/Calendar-CY-mbpPO.css` | css |  | 6.2 | 1.5 | 1.3 |
| `assets/VenueOffers-2FaC_Etb.js` | lazy |  | 6.1 | 2.4 | 2.1 |
| `assets/Venues-Bpw7rW04.js` | lazy |  | 6.0 | 2.4 | 2.2 |
| `assets/IconToggleLeft-CBq96aaO.js` | shared |  | 5.9 | 1.2 | 1.0 |
| `assets/WorkspacePreparationScreen-DKRwS4Oi.js` | lazy |  | 5.2 | 2.3 | 2.0 |
| `assets/ExperiencePage-Djp0ankz.js` | lazy |  | 4.7 | 1.6 | 1.3 |
| `assets/useQueries-CLYzUvrZ.js` | shared |  | 4.5 | 1.9 | 1.7 |
| `assets/MyWorkspaceGeneralPage-LnRQ2K0c.js` | lazy |  | 4.4 | 1.8 | 1.6 |
| `assets/MyWorkspaceDomainsPage-PIf8KBQI.js` | lazy |  | 4.0 | 1.8 | 1.5 |
| `assets/ResetPassword-D_vRv7o3.js` | lazy |  | 3.8 | 1.6 | 1.4 |
| `assets/CreateProfileScreen-C2-OXarl.js` | lazy |  | 3.7 | 1.6 | 1.4 |
| `assets/Offers-D-K_ZvE3.css` | css |  | 3.6 | 1.0 | 0.8 |
| `assets/OAuthCallbackComplete-BtLEs-pN.js` | lazy |  | 3.6 | 1.5 | 1.3 |
| `assets/PhoneInput-DpsRipQV.css` | css |  | 3.2 | 0.7 | 0.6 |
| `assets/BulkActionBar-pd4kEhEP.js` | shared |  | 3.0 | 1.3 | 1.1 |
| `assets/SetPassword-BVxZIaBL.js` | lazy |  | 3.0 | 1.3 | 1.1 |
| `assets/ForgotPassword-BNbPURxy.js` | lazy |  | 2.7 | 1.3 | 1.1 |
| `assets/LoginHandoffLanding-zME8nXS8.js` | lazy |  | 2.4 | 1.1 | 1.0 |
| `assets/WorkspaceRolesPage-AQB5CpjH.js` | lazy |  | 2.3 | 1.1 | 0.9 |
| `assets/SettingsLayout-CPkcL1la.js` | lazy |  | 2.2 | 0.9 | 0.8 |
| `assets/SecurityPage-B_OMZO2h.css` | css |  | 2.1 | 0.7 | 0.6 |
| `assets/Support-CO7A8mZJ.js` | lazy |  | 2.1 | 1.0 | 0.8 |
| `assets/ProfilePage-C3LJLxAO.css` | css |  | 2.1 | 0.7 | 0.5 |
| `assets/help-LaqJ_8_F.css` | css |  | 2.1 | 0.7 | 0.6 |
| `assets/useColumnVisibility-BUeotXyA.js` | shared |  | 2.0 | 1.0 | 0.9 |
| `assets/ConfirmEmailChange-XqgmlIqa.js` | lazy |  | 1.9 | 0.9 | 0.8 |
| `assets/AuthSuccess-C9TRQ9S3.js` | shared |  | 1.9 | 1.1 | 0.9 |
| `assets/RoleEditorMain-B8wjjT31.css` | css |  | 1.8 | 0.6 | 0.5 |
| `assets/AvatarPicker-CGaJkI_X.js` | shared |  | 1.7 | 0.8 | 0.7 |
| `assets/SetupStageList-CuBfn9xP.js` | shared |  | 1.6 | 0.8 | 0.7 |
| `assets/password-guidance-DaexOwDN.css` | css |  | 1.5 | 0.6 | 0.5 |
| `assets/SecurityAuthenticationPage-5lc0_Rfo.js` | lazy |  | 1.3 | 0.7 | 0.6 |
| `assets/Shifts-LCM0tAPD.css` | css |  | 1.1 | 0.4 | 0.3 |
| `assets/reauthReturn-CV2P3Iah.js` | shared |  | 1.1 | 0.6 | 0.5 |
| `assets/useArchiveRestore-Do7OTMnK.js` | shared |  | 1.1 | 0.6 | 0.5 |
| `assets/useRecordSelection-gLU7su1K.js` | shared |  | 1.0 | 0.5 | 0.5 |
| `assets/WorkspaceGeneralPage-CmdFnqa-.js` | lazy |  | 1.0 | 0.4 | 0.4 |
| `assets/WorkspaceDomainsPage-DZQZPx1E.js` | lazy |  | 1.0 | 0.6 | 0.5 |
| `assets/IconHeadset-CRtMcb71.js` | shared |  | 1.0 | 0.4 | 0.3 |
| `assets/Reports-dchmdEtN.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/RecordOpenAction-twcSu2XI.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/IconAdjustments-BAW-IRw-.js` | shared |  | 0.7 | 0.3 | 0.3 |
| `assets/IconLayoutKanban-DJ6S02U2.js` | shared |  | 0.6 | 0.3 | 0.3 |
| `assets/IconArchiveOff-DyCTlKc0.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconUserExclamation-COWgZd2Y.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconDeviceFloppy-BNIpvjIB.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconDeviceTablet-CpjoTxRv.js` | shared |  | 0.5 | 0.3 | 0.2 |
| `assets/IconShieldCheck-DOPC62UA.js` | shared |  | 0.4 | 0.3 | 0.3 |
| `assets/PhoneInput-DHUrWdoA.js` | lazy |  | 0.4 | 0.3 | 0.2 |
| `assets/IconMinus-DRK4Hoel.js` | shared |  | 0.3 | 0.3 | 0.2 |
| `assets/RecordOpenAction-DovWJn4p.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/ManagedByPlatformAdminNotice-ChO4MbD5.js` | shared |  | 0.2 | 0.2 | 0.2 |
| `assets/SettingsHeaderActions-RQqCFAaE.js` | shared |  | 0.2 | 0.2 | 0.1 |
| `assets/AiChatPage-VAatLMPh.js` | lazy |  | 0.1 | 0.1 | 0.1 |

## Lighthouse (before)

`/login`, local, `vite preview` of the production build (gzip transfer), Windows laptop, headless Chromium 1248:

| page | preset | score | LCP ms | TBT ms | CLS | FCP ms | Speed Index ms | the 5 scores |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| /login | mobile | 80 | 5124 | 70 | 0.004 | 1373 | 2108 | 72, 62, 81, 80, 84 |
| /login | desktop | 98 | 1124 | 43 | 0.001 | 382 | 823 | 98, 98, 98, 98, 98 |

All five pages on the live `single` stack in CI (`perf-web-lighthouse` run 51178893121, ubuntu-latest, PR #468 at
`f6d261927`; production build served UNCOMPRESSED by the edge adapter, signed in as the seeded synthetic admin for the
four console pages; every run landed on the page asked for):

| page | preset | score | LCP ms | TBT ms | CLS | FCP ms | Speed Index ms | the 5 scores |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| /login | mobile | 69 | 12801 | 18 | 0.000 | 2561 | 4524 | 69, 69, 69, 69, 70 |
| /login | desktop | 86 | 2368 | 0 | 0.000 | 565 | 1407 | 86, 87, 86, 86, 87 |
| / | mobile | 81 | 2557 | 339 | 0.001 | 2557 | 5586 | 80, 81, 81, 81, 83 |
| / | desktop | 85 | 2464 | 0 | 0.003 | 569 | 1479 | 85, 85, 85, 85, 85 |
| /shifts | mobile | 84 | 2557 | 115 | 0.116 | 2557 | 5477 | 84, 85, 84, 84, 84 |
| /shifts | desktop | 99 | 566 | 0 | 0.001 | 566 | 1430 | 98, 99, 99, 98, 99 |
| /offers | mobile | 89 | 2555 | 105 | 0.003 | 2555 | 5400 | 89, 89, 88, 89, 89 |
| /offers | desktop | 99 | 566 | 0 | 0.000 | 566 | 1368 | 99, 99, 99, 99, 99 |
| /payroll | mobile | 90 | 2556 | 86 | 0.000 | 2556 | 4928 | 89, 91, 89, 90, 90 |
| /payroll | desktop | 82 | 3077 | 0 | 0.000 | 565 | 1400 | 83, 82, 82, 83, 82 |

## What the numbers say

- The first download is one 1,996 KiB entry chunk (571 KiB gzip) plus 293 KiB of CSS: Login, the shell (Layout) and the
  Dashboard are all in it, along with everything they import.
- Most console pages are already lazy (`src/shell/consolePages.ts`, `lazyWithPreload`), so a page adds only 87-117 KiB.
  The first download is the problem, not the pages.
- `sidebar-icon-catalogue` (2,024 KiB raw, 272 KiB gzip) is the largest file in the build, but it is already lazy and
  loaded only on demand (a custom sidebar icon outside the built-in set: `src/shell/sidebar-icons.ts`).

## After W2 (every page lazy; AddressInput's country list on demand)

What changed: Dashboard, Up next and the 404 page became lazy (`lazyWithPreload`, like every other page); the App
preloads the Dashboard's code when the browser is idle, so signing in does not wait for it. AddressInput (Create staff,
Create venue, the user detail address field) imported every country flag and the libphonenumber country list
statically; that put them back into the first download after `LazyPhoneInput` had split them out on 2026-11-11. The
country list is now its own chunk, loaded when an address field mounts and preloaded at idle after sign-in.

| | before (W1) | after W2 | change |
| --- | ---: | ---: | ---: |
| first download JS raw KiB | 1996.2 | 1527.2 | -469.0 (-23.5 %) |
| first download JS gzip KiB | 571.2 | 460.4 | -110.8 (-19.4 %) |
| first download CSS raw / gzip KiB | 292.8 / 51.5 | 272.1 / 47.9 | -20.7 / -3.6 |
| **first download JS+CSS raw / gzip KiB** | **2289.0 / 622.7** | **1799.3 / 508.4** | **-489.7 / -114.3 (-21.4 % / -18.4 %)** |
| / (dashboard) cold, gzip KiB | 622.7 | 522.6 | -100.1 |
| /shifts cold, gzip KiB | 651.2 | 542.6 | -108.6 |
| /offers cold, gzip KiB | 650.8 | 540.7 | -110.1 |
| /payroll cold, gzip KiB | 656.3 | 546.1 | -110.2 |

Lighthouse `/login`, local (same laptop, same method as the W1 row): mobile 80 -> **82** (LCP 5124 -> 4762 ms,
TBT 70 -> 9 ms, CLS 0.004 -> 0.004); desktop 98 -> 98 (LCP 1124 -> 1022 ms). The CI numbers for all five pages are in
the W2 PR (the `perf-web-lighthouse` run on it).

Still in the first download, not changed here (the shell stays in the first download by the owner's rule; each needs its
own decision): three copies of the animation library (`framer-motion` 11.18 at the root, plus the copies that `motion`
12 and `sileo` bring: about 0.9 MB before minification), the sidebar icon-name map `src/shell/sidebar-icon-names.ts`
(152 KB before minification) and the shell's drawers (user detail, create staff/venue, shift drawers, AI panel).

### Bundle after W2

#### First download (sign-in page, before any route chunk)

| part | files | raw KiB | gzip KiB | brotli KiB |
| --- | ---: | ---: | ---: | ---: |
| JS | 1 | 1527.2 | 460.4 | 332.1 |
| CSS | 1 | 272.1 | 47.9 | 39.2 |
| index.html | 1 | 1.1 | 0.6 | 0.4 |
| **JS + CSS** | 2 | **1799.3** | **508.4** | **371.3** |

#### Per route: what a cold load of the page downloads (first download + its lazy chunks)

| route | lazy modules | added raw KiB | added gzip KiB | total raw KiB | total gzip KiB |
| --- | --- | ---: | ---: | ---: | ---: |
| /login | (all in the first download) | 0.0 | 0.0 | 1799.3 | 508.4 |
| / (dashboard) | Dashboard | 46.4 | 14.2 | 1845.7 | 522.6 |
| /shifts | Shifts | 102.3 | 34.3 | 1901.6 | 542.6 |
| /offers | Offers | 100.7 | 32.3 | 1899.9 | 540.7 |
| /payroll | Payroll | 127.2 | 37.8 | 1926.5 | 546.1 |

#### Every chunk (104 files, largest first)

| file | kind | first download | raw KiB | gzip KiB | brotli KiB |
| --- | --- | --- | ---: | ---: | ---: |
| `assets/sidebar-icon-catalogue-D2Up_Tg3.js` | lazy |  | 2023.7 | 272.4 | 202.2 |
| `assets/index-AU7fcj-B.js` | entry | yes | 1527.2 | 460.4 | 332.1 |
| `assets/QueueMetricsChart-DffudJIj.js` | lazy |  | 373.7 | 103.1 | 84.4 |
| `assets/index-DhKx04Pt.css` | css | yes | 272.1 | 47.9 | 39.2 |
| `assets/addressCountries-D_xuLvNP.js` | lazy |  | 228.3 | 50.5 | 41.2 |
| `assets/index-tYMIGEx9.js` | shared |  | 194.3 | 47.2 | 40.0 |
| `assets/AiSettingsPage-Cf6p4H7h.js` | lazy |  | 93.4 | 24.1 | 20.4 |
| `assets/AdminPanelPage-CjL2Snyh.js` | lazy |  | 80.1 | 19.9 | 17.1 |
| `assets/TableToolbar-BhQ-WfIK.js` | shared |  | 43.0 | 14.6 | 13.2 |
| `assets/Payroll-CHK3WgvP.js` | lazy |  | 39.9 | 11.2 | 10.0 |
| `assets/VenueOfferPipeline-D663hbW-.js` | lazy |  | 34.9 | 11.2 | 10.0 |
| `assets/Users-ds59c6g0.js` | lazy |  | 30.9 | 8.7 | 7.5 |
| `assets/Calendar-D6F5CMeO.js` | lazy |  | 26.1 | 7.3 | 6.5 |
| `assets/MembersPage-CRQjonA1.js` | lazy |  | 25.1 | 7.5 | 6.6 |
| `assets/SecurityPage-iJR8ZqaZ.js` | lazy |  | 24.4 | 7.4 | 6.5 |
| `assets/AiSettingsPage-Cdlhl1Tm.css` | css |  | 23.2 | 4.3 | 3.8 |
| `assets/Dashboard-DP-gmb6z.js` | lazy |  | 22.4 | 7.0 | 6.3 |
| `assets/TableToolbar-DzpUDrzI.css` | css |  | 20.0 | 3.9 | 3.4 |
| `assets/VenueOfferPipeline-BYkktm7J.css` | css |  | 18.4 | 3.7 | 3.3 |
| `assets/InitialManagerPage-CmvO93AN.js` | lazy |  | 17.6 | 5.6 | 5.0 |
| `assets/MembersPage-CUxZCBPW.css` | css |  | 17.5 | 3.3 | 2.8 |
| `assets/Offers-DUmcRVEY.js` | lazy |  | 16.3 | 5.3 | 4.8 |
| `assets/Shifts-BHRU8ja6.js` | lazy |  | 14.7 | 5.3 | 4.7 |
| `assets/ActivateAccount-BNciKTJP.js` | lazy |  | 14.7 | 5.5 | 4.9 |
| `assets/AdminPanelPage-D2tEJgew.css` | css |  | 14.3 | 3.0 | 2.6 |
| `assets/RoleObjectSteps-DrAL-RmA.js` | lazy |  | 13.3 | 4.1 | 3.7 |
| `assets/Dashboard-opdZLv7h.css` | css |  | 12.8 | 2.8 | 2.4 |
| `assets/ProfilePage-jt94guhJ.js` | lazy |  | 11.5 | 4.0 | 3.5 |
| `assets/UpNextRoute-D0NprEpM.js` | lazy |  | 10.6 | 4.0 | 3.5 |
| `assets/RoleEditorLayout-CbmI2AAi.css` | css |  | 10.5 | 2.3 | 2.0 |
| `assets/Payroll-CJH_ivjz.css` | css |  | 9.7 | 2.0 | 1.8 |
| `assets/RoleEditorLayout-B_aIzFRE.js` | lazy |  | 9.3 | 3.9 | 3.4 |
| `assets/RoleEditorMain-CJANdMLR.js` | lazy |  | 9.2 | 3.0 | 2.7 |
| `assets/AcceptInvitation-BVQZ91Ze.js` | lazy |  | 9.1 | 3.3 | 2.9 |
| `assets/SettingsLayout-OUqUrYh5.css` | css |  | 8.9 | 2.1 | 1.7 |
| `assets/AccountPage-BldlPW5k.js` | lazy |  | 8.2 | 2.8 | 2.5 |
| `assets/CreateWorkspaceScreen-Da4Pl-oy.js` | lazy |  | 7.8 | 3.0 | 2.6 |
| `assets/ListPresentation-DHxC3krB.js` | shared |  | 7.3 | 2.9 | 2.6 |
| `assets/HelpCenter-DFnqKEgV.js` | lazy |  | 6.9 | 2.6 | 2.2 |
| `assets/Reports-DYCJsX5R.js` | lazy |  | 6.8 | 2.7 | 2.4 |
| `assets/AuditLog-BiBFpOR_.js` | lazy |  | 6.5 | 2.6 | 2.3 |
| `assets/ActivateAccount-cECXhNxr.css` | css |  | 6.2 | 1.8 | 1.5 |
| `assets/Calendar-CY-mbpPO.css` | css |  | 6.2 | 1.5 | 1.3 |
| `assets/VenueOffers-BZPH9-eC.js` | lazy |  | 6.2 | 2.4 | 2.2 |
| `assets/Venues-Dd5ql07n.js` | lazy |  | 6.0 | 2.4 | 2.2 |
| `assets/IconToggleLeft-FNKSHBo8.js` | shared |  | 5.9 | 1.2 | 1.0 |
| `assets/WorkspacePreparationScreen-BsfhgEeX.js` | lazy |  | 5.2 | 2.3 | 2.0 |
| `assets/UpNextRoute-D4esmN1Y.css` | css |  | 5.1 | 1.4 | 1.1 |
| `assets/ExperiencePage-BfstLJo3.js` | lazy |  | 4.7 | 1.6 | 1.3 |
| `assets/useQueries-BQ-cfgqH.js` | shared |  | 4.5 | 1.9 | 1.7 |
| `assets/MyWorkspaceGeneralPage-CNwf1FD2.js` | lazy |  | 4.4 | 1.8 | 1.6 |
| `assets/ShiftTimelinePanel-icHCxfhf.js` | shared |  | 4.2 | 1.6 | 1.4 |
| `assets/MyWorkspaceDomainsPage-BdqNkO2p.js` | lazy |  | 4.0 | 1.8 | 1.5 |
| `assets/ResetPassword-C0D9_Y_B.js` | lazy |  | 3.8 | 1.6 | 1.4 |
| `assets/CreateProfileScreen-C-agouRL.js` | lazy |  | 3.7 | 1.6 | 1.4 |
| `assets/Offers-D-K_ZvE3.css` | css |  | 3.6 | 1.0 | 0.8 |
| `assets/OAuthCallbackComplete-DR_NuOub.js` | lazy |  | 3.6 | 1.5 | 1.3 |
| `assets/PhoneInput-DpsRipQV.css` | css |  | 3.2 | 0.7 | 0.6 |
| `assets/BulkActionBar-C7QH-fen.js` | shared |  | 3.0 | 1.2 | 1.1 |
| `assets/SetPassword-DXMxI6YC.js` | lazy |  | 3.0 | 1.3 | 1.1 |
| `assets/ListPresentation-CAMyRqLp.css` | css |  | 2.8 | 0.9 | 0.7 |
| `assets/ForgotPassword-9j7oMZC7.js` | lazy |  | 2.7 | 1.3 | 1.1 |
| `assets/LoginHandoffLanding-c4BhpZ4Q.js` | lazy |  | 2.4 | 1.1 | 1.0 |
| `assets/WorkspaceRolesPage-D3eMETP6.js` | lazy |  | 2.3 | 1.1 | 0.9 |
| `assets/SettingsLayout-Z9Dtwk9Z.js` | lazy |  | 2.2 | 0.9 | 0.8 |
| `assets/SecurityPage-B_OMZO2h.css` | css |  | 2.1 | 0.7 | 0.6 |
| `assets/Support-4zw40Tpg.js` | lazy |  | 2.1 | 1.0 | 0.8 |
| `assets/ProfilePage-C3LJLxAO.css` | css |  | 2.1 | 0.7 | 0.5 |
| `assets/help-LaqJ_8_F.css` | css |  | 2.1 | 0.7 | 0.6 |
| `assets/useColumnVisibility-B4Juj4ta.js` | shared |  | 2.0 | 1.0 | 0.9 |
| `assets/ConfirmEmailChange-K7q7E2yg.js` | lazy |  | 1.9 | 0.9 | 0.8 |
| `assets/AuthSuccess-DdIvlzYg.js` | shared |  | 1.9 | 1.1 | 0.9 |
| `assets/RoleEditorMain-B8wjjT31.css` | css |  | 1.8 | 0.6 | 0.5 |
| `assets/AvatarPicker-BSlIp0Am.js` | shared |  | 1.7 | 0.8 | 0.7 |
| `assets/SetupStageList-Cq7qvB1D.js` | shared |  | 1.6 | 0.8 | 0.7 |
| `assets/password-guidance-DaexOwDN.css` | css |  | 1.5 | 0.6 | 0.5 |
| `assets/SecurityAuthenticationPage-Dm9LAole.js` | lazy |  | 1.3 | 0.7 | 0.6 |
| `assets/Shifts-LCM0tAPD.css` | css |  | 1.1 | 0.4 | 0.3 |
| `assets/reauthReturn-C2Xhvi13.js` | shared |  | 1.1 | 0.6 | 0.5 |
| `assets/useArchiveRestore-CVQzGT63.js` | shared |  | 1.1 | 0.6 | 0.5 |
| `assets/useRecordSelection-_wGllHJ-.js` | shared |  | 1.0 | 0.5 | 0.5 |
| `assets/WorkspaceGeneralPage-Dxcgclgi.js` | lazy |  | 1.0 | 0.4 | 0.4 |
| `assets/WorkspaceDomainsPage-sRKU0lB9.js` | lazy |  | 1.0 | 0.6 | 0.5 |
| `assets/IconHeadset-BLx84kl6.js` | shared |  | 1.0 | 0.4 | 0.3 |
| `assets/index-BeKz3bf2.js` | shared |  | 0.9 | 0.6 | 0.5 |
| `assets/Reports-dchmdEtN.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/RecordOpenAction-twcSu2XI.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/IconCircleDashed-H4NRr89m.js` | shared |  | 0.8 | 0.4 | 0.3 |
| `assets/IconAdjustments-pCfiaY1l.js` | shared |  | 0.7 | 0.3 | 0.3 |
| `assets/IconLayoutKanban-DBd90fM6.js` | shared |  | 0.6 | 0.3 | 0.3 |
| `assets/IconClipboardCheck-Bn9p3q5d.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconArchiveOff-D4R1sGpx.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconUserExclamation-CQxVoAbv.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/IconDeviceFloppy-Dl609nEH.js` | shared |  | 0.5 | 0.3 | 0.3 |
| `assets/PhoneInput-CELMFsc2.js` | lazy |  | 0.5 | 0.3 | 0.2 |
| `assets/IconDeviceTablet-De-usYIy.js` | shared |  | 0.5 | 0.3 | 0.2 |
| `assets/IconShieldCheck-BsxlGXxQ.js` | shared |  | 0.4 | 0.3 | 0.3 |
| `assets/IconArrowUpRight-leQB-nLL.js` | shared |  | 0.4 | 0.3 | 0.2 |
| `assets/NotFound-PhY-V8Dd.js` | lazy |  | 0.3 | 0.3 | 0.2 |
| `assets/RecordOpenAction-Dj-_YMK5.js` | shared |  | 0.3 | 0.3 | 0.2 |
| `assets/IconMinus-C8VfMBtX.js` | shared |  | 0.3 | 0.3 | 0.2 |
| `assets/ManagedByPlatformAdminNotice-B6kmaGwd.js` | shared |  | 0.2 | 0.2 | 0.2 |
| `assets/SettingsHeaderActions-FzENuCA_.js` | shared |  | 0.2 | 0.2 | 0.2 |
| `assets/AiChatPage-BYYOdMXB.js` | lazy |  | 0.1 | 0.1 | 0.1 |

## W3: chunk-size limit (the build fails when a chunk is over its limit)

`perf/chunk-size-limit-plugin.ts`, in every `vite build` (`apply: 'build'`, no flag can turn it off). It checks the
minified, uncompressed bytes of every emitted JavaScript chunk and CSS file after they are written, and fails the build
with every oversized file named. Limits, from the W2 sizes above, about 5 % headroom:

| limit | applies to | measured after W2 | limit | headroom |
| --- | --- | ---: | ---: | ---: |
| entry | the main chunk index.html loads (Login, the shell) | 1,563,828 B (1527.2 KiB) | 1600 KiB (W5: 1540) | +4.8 % |
| catalog | `src/shell/sidebar-icon-catalogue.ts` (lazy, on demand) | 2,072,315 B (2023.7 KiB) | 2125 KiB (W5: 1355) | +5.0 % |
| other | every other chunk and CSS file | largest 382,713 B (QueueMetricsChart, 373.7 KiB) | 400 KiB (W5: 376) | +7.0 % |

Why about 5 %: ordinary feature work fits for several PRs, but one new heavy library in the first download does not
(the country-flag set W2 moved out was 228 KiB, three times the entry's headroom). Raising a limit is an owner
decision, recorded here; the fix for a failure is to load the new code lazily.

## After W5 (Phase C for the web app: Vite 8, @vitejs/plugin-react-swc, Lightning CSS as the CSS minifier only)

Vite 6.4.6 -> 8.4.5 (Rolldown bundler, Oxc JS minifier), `@vitejs/plugin-react` 4 -> `@vitejs/plugin-react-swc` 4.3.3
(SWC for the React transform in dev and build), `build.cssMinify: 'lightningcss'` with `css.transformer: 'postcss'`
kept (owner decision Q18). Lightning CSS comes with Vite 8 (a dependency of `vite`, MPL-2.0), not added directly.
`build.target` stays Vite 6's default (`es2020, edge88, firefox78, chrome87, safari14`): Vite 8's default
(`baseline-widely-available`: Chrome/Edge 111, Firefox 114, Safari 16.4) would drop browsers the app supports today.
The W3 limits were tightened to the new sizes (about 5 % headroom again): entry 1540 KiB, catalogue 1355 KiB, other
376 KiB.

### Full before / after

Bundle (`perf/measure-bundle.mjs`, KiB):

| | W1 baseline (main) | W2 lazy pages | W3 limit | W5 Vite 8 | W1 -> W5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| first download JS raw | 1996.2 | 1527.2 | 1527.2 | 1467.9 | -26.5 % |
| first download JS gzip | 571.2 | 460.4 | 460.4 | 446.3 | -21.9 % |
| first download CSS raw / gzip | 292.8 / 51.5 | 272.1 / 47.9 | 272.1 / 47.9 | 274.1 / 47.5 | -6.4 % / -7.8 % |
| **first download JS+CSS raw** | **2289.0** | **1799.3** | **1799.3** | **1742.0** | **-23.9 %** |
| **first download JS+CSS gzip** | **622.7** | **508.4** | **508.4** | **493.8** | **-20.7 %** |
| first download JS+CSS brotli | 463.9 | 371.3 | 371.3 | 357.6 | -22.9 % |
| / (dashboard) cold, gzip | 622.7 | 522.6 | 522.6 | 507.7 | -18.5 % |
| /shifts cold, gzip | 651.2 | 542.6 | 542.6 | 526.7 | -19.1 % |
| /offers cold, gzip | 650.8 | 540.7 | 540.7 | 524.7 | -19.4 % |
| /payroll cold, gzip | 656.3 | 546.1 | 546.1 | 530.0 | -19.2 % |
| largest chunk (icon catalogue, lazy) raw | 2023.6 | 2023.7 | 2023.7 | 1289.5 | -36.3 % |
| production build time, this laptop | ~31 s | ~31 s | ~24 s | ~4-13 s | |

Lighthouse `/login`, local `vite preview`, median of 5 (same laptop, same method):

| preset | W1 | W2 | W5 |
| --- | --- | --- | --- |
| mobile score / LCP / TBT / CLS | 80 / 5124 / 70 / 0.004 | 82 / 4762 / 9 / 0.004 | 83 / 4687 / 5 / 0.004 |
| desktop score / LCP / TBT / CLS | 98 / 1124 / 43 / 0.001 | 98 / 1022 / 0 / 0.001 | 98 / 1020 / 0 / 0.001 |

Lighthouse in CI (live single stack, uncompressed transfer; median of 5; W1 run 51178893121, W2 run 51182427195, W3
run 51183138752; W3's bundle is byte-identical to W2's, so the W2/W3 difference is the runner's noise, up to about 5
points). The W5 comparison, as medians of 3 CI runs, follows this table.

| page / preset | W1 score, LCP, TBT | W2 | W3 (same bundle as W2) |
| --- | --- | --- | --- |
| /login mobile | 69, 12801, 18 | 70, 11425, 36 | 70, 11386, 19 |
| /login desktop | 86, 2368, 0 | 90, 2019, 0 | 90, 2057, 0 |
| / mobile | 81, 2557, 339 | 85, 2560, 257 | 90, 2559, 70 |
| / desktop | 85, 2464, 0 | 88, 2161, 0 | 89, 2137, 0 |
| /shifts mobile | 84, 2557, 115 | 84, 2555, 165 | 86, 2554, 90 |
| /shifts desktop | 99, 566, 0 | 99, 529, 0 | 99, 525, 0 |
| /offers mobile | 89, 2555, 105 | 89, 2558, 150 | 90, 2555, 80 |
| /offers desktop | 99, 566, 0 | 99, 529, 0 | 99, 524, 0 |
| /payroll mobile | 90, 2556, 86 | 89, 2557, 157 | 91, 2555, 90 |
| /payroll desktop | 82, 3077, 0 | 85, 2594, 0 | 86, 2515, 0 |

CLS is the same in every run (/shifts mobile 0.116-0.117 throughout).

Final CI comparison: **median of 3 CI runs per page and preset** (each run is itself the median of 5 Lighthouse
runs). W1 = run 51178893121 + run 51182143634 attempts 1-2 (both commits build the same bundle); W2/W3 = run
51182427195 + run 51183138752 attempts 1-2 (W2 and W3 build byte-identical bundles); W5 = run 51186254861 attempts
1-3. Scores; LCP and TBT in ms.

| page / preset | W1 score | W2/W3 | **W5** | W1 LCP | W2/W3 | **W5** | W1 TBT | W2/W3 | **W5** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| /login mobile | 69 | 70 | **70** | 12942 | 11386 | **11143** | 32 | 36 | **38** |
| /login desktop | 87 | 90 | **90** | 2368 | 2021 | **2032** | 0 | 0 | **0** |
| / mobile | 81 | 85 | **84** | 2560 | 2559 | **2563** | 339 | 257 | **303** |
| / desktop | 85 | 88 | **89** | 2473 | 2156 | **2092** | 0 | 0 | **0** |
| /shifts mobile | 84 | 85 | **84** | 2557 | 2555 | **2557** | 115 | 131 | **171** |
| /shifts desktop | 99 | 99 | **99** | 566 | 525 | **527** | 0 | 0 | **0** |
| /offers mobile | 89 | 89 | **89** | 2555 | 2557 | **2556** | 105 | 143 | **154** |
| /offers desktop | 99 | 99 | **99** | 566 | 528 | **528** | 0 | 0 | **0** |
| /payroll mobile | 89 | 90 | **89** | 2555 | 2556 | **2556** | 109 | 136 | **173** |
| /payroll desktop | 82 | 85 | **85** | 3077 | 2594 | **2651** | 0 | 0 | **0** |

CLS is unchanged in every run (/shifts mobile 0.116 throughout; everything else 0.000-0.003).

Reading it:
- W1 -> W5 the desktop scores rise 3-4 points on /login, / and /payroll, and desktop LCP drops 300-430 ms on
  those three. That comes from W2's smaller first download, not from Vite 8.
- W2 -> W5 is flat within noise for score and LCP. Mobile TBT on the signed-in pages is 10-40 ms higher in the W5
  medians (/shifts 131 -> 171, /payroll 136 -> 173). That is inside the run-to-run spread seen on one bundle (W2 vs
  W3, same bytes: / 257 vs 70), so it is not proven to be a regression; it is recorded here, not hidden.
- In CI /login mobile is a steady 69-70 in all nine runs (LCP ~11 s, because the live stack serves uncompressed
  files under mobile throttling). The 80-83 /login figures are the local `vite preview` runs, a different setup.

### Bundle after W5

#### First download (sign-in page, before any route chunk)

| part | files | raw KiB | gzip KiB | brotli KiB |
| --- | ---: | ---: | ---: | ---: |
| JS | 2 | 1467.9 | 446.3 | 318.7 |
| CSS | 1 | 274.1 | 47.5 | 38.8 |
| index.html | 1 | 1.2 | 0.6 | 0.4 |
| **JS + CSS** | 3 | **1742.0** | **493.8** | **357.6** |

#### Per route: what a cold load of the page downloads (first download + its lazy chunks)

| route | lazy modules | added raw KiB | added gzip KiB | total raw KiB | total gzip KiB |
| --- | --- | ---: | ---: | ---: | ---: |
| /login | (all in the first download) | 0.0 | 0.0 | 1742.0 | 493.8 |
| / (dashboard) | Dashboard | 45.9 | 14.0 | 1787.9 | 507.7 |
| /shifts | Shifts | 100.4 | 32.9 | 1842.4 | 526.7 |
| /offers | Offers | 98.8 | 31.0 | 1840.8 | 524.7 |
| /payroll | Payroll | 125.2 | 36.2 | 1867.2 | 530.0 |

#### Every chunk (105 files, largest first)

| file | kind | first download | raw KiB | gzip KiB | brotli KiB |
| --- | --- | --- | ---: | ---: | ---: |
| `assets/index-hR97OtSw.js` | entry | yes | 1466.9 | 445.7 | 318.2 |
| `assets/sidebar-icon-catalogue-DutMC2kV.js` | lazy |  | 1289.5 | 239.8 | 184.3 |
| `assets/QueueMetricsChart-KFJOQqLo.js` | lazy |  | 357.5 | 92.9 | 76.9 |
| `assets/index-SrkNgNr4.css` | css | yes | 274.1 | 47.5 | 38.8 |
| `assets/addressCountries-CVnlKP85.js` | lazy |  | 226.8 | 49.1 | 40.9 |
| `assets/min-CgHGGRVS.js` | shared |  | 194.7 | 46.5 | 39.4 |
| `assets/AiSettingsPage-BwmLIKt9.js` | lazy |  | 92.9 | 23.2 | 19.8 |
| `assets/AdminPanelPage-CAFsGld0.js` | lazy |  | 79.8 | 19.4 | 16.7 |
| `assets/TableToolbar-BI_G0gXV.js` | shared |  | 41.5 | 13.6 | 12.3 |
| `assets/Payroll-Cg7QqquO.js` | lazy |  | 39.7 | 10.8 | 9.7 |
| `assets/VenueOfferPipeline-KjOAVDRs.js` | lazy |  | 34.8 | 10.9 | 9.8 |
| `assets/Users-qkP9Bubd.js` | lazy |  | 30.8 | 8.2 | 7.2 |
| `assets/Calendar-B-7reEUq.js` | lazy |  | 25.9 | 7.1 | 6.3 |
| `assets/MembersPage-BJkzxKAx.js` | lazy |  | 24.9 | 7.3 | 6.4 |
| `assets/SecurityPage-B0uUAKVb.js` | lazy |  | 24.2 | 7.2 | 6.3 |
| `assets/AiSettingsPage-h-1AM_YY.css` | css |  | 23.7 | 4.4 | 3.9 |
| `assets/Dashboard-BOf4se9H.js` | lazy |  | 22.3 | 6.9 | 6.2 |
| `assets/TableToolbar-YKOxTgo3.css` | css |  | 19.9 | 3.8 | 3.4 |
| `assets/VenueOfferPipeline-1CaRBTun.css` | css |  | 18.3 | 3.7 | 3.2 |
| `assets/MembersPage-BmCmxzG5.css` | css |  | 17.7 | 3.2 | 2.8 |
| `assets/InitialManagerPage-DwzI8b5K.js` | shared |  | 17.5 | 5.5 | 4.9 |
| `assets/Offers-8oUn8nen.js` | lazy |  | 16.2 | 5.1 | 4.6 |
| `assets/AdminPanelPage-CKGNJdN6.css` | css |  | 14.6 | 3.0 | 2.6 |
| `assets/Shifts-De-vfONH.js` | lazy |  | 14.6 | 5.2 | 4.6 |
| `assets/ActivateAccount-Hq5LJLKz.js` | lazy |  | 14.5 | 5.3 | 4.8 |
| `assets/RoleObjectSteps-CFg4zR6l.js` | lazy |  | 13.2 | 4.0 | 3.6 |
| `assets/Dashboard-CJ1cMziV.css` | css |  | 12.8 | 2.8 | 2.5 |
| `assets/ProfilePage-jOrs78TA.js` | lazy |  | 11.4 | 3.9 | 3.4 |
| `assets/UpNextRoute-DnKntfVX.js` | lazy |  | 10.6 | 3.9 | 3.5 |
| `assets/RoleEditorLayout-DmYG0q98.css` | css |  | 10.5 | 2.3 | 2.0 |
| `assets/Payroll-vX5TBmrU.css` | css |  | 9.6 | 2.0 | 1.7 |
| `assets/RoleEditorMain-CcTSDMrT.js` | lazy |  | 9.2 | 3.0 | 2.7 |
| `assets/RoleEditorLayout-WJp8ZTv7.js` | shared |  | 9.2 | 3.8 | 3.3 |
| `assets/AcceptInvitation-DNh_qpw2.js` | lazy |  | 9.1 | 3.3 | 2.9 |
| `assets/SettingsLayout-CKYzfjyX.css` | css |  | 8.9 | 2.0 | 1.7 |
| `assets/AccountPage-CNm8NdK_.js` | lazy |  | 8.2 | 2.8 | 2.5 |
| `assets/CreateWorkspaceScreen-CIuIepKP.js` | lazy |  | 7.8 | 3.0 | 2.6 |
| `assets/ListPresentation-DZHnB19r.js` | shared |  | 7.3 | 2.9 | 2.6 |
| `assets/HelpCenter-DSWRS9RH.js` | lazy |  | 7.0 | 2.7 | 2.2 |
| `assets/Reports-C3SlyAgv.js` | lazy |  | 6.9 | 2.7 | 2.4 |
| `assets/AuditLog-B32854uB.js` | lazy |  | 6.3 | 2.5 | 2.2 |
| `assets/ActivateAccount-DnyWMMnv.css` | css |  | 6.2 | 1.8 | 1.5 |
| `assets/Calendar-C-GgWm5U.css` | css |  | 6.2 | 1.5 | 1.3 |
| `assets/VenueOffers-BoizX_TT.js` | lazy |  | 6.1 | 2.4 | 2.1 |
| `assets/Venues-aKb1QfcP.js` | lazy |  | 6.0 | 2.4 | 2.1 |
| `assets/UpNextRoute-CIMY0l4V.css` | css |  | 5.5 | 1.4 | 1.2 |
| `assets/WorkspacePreparationScreen-BBc8Lh3u.js` | lazy |  | 5.2 | 2.3 | 2.0 |
| `assets/ExperiencePage-BcW0VMsb.js` | lazy |  | 4.8 | 1.6 | 1.3 |
| `assets/MyWorkspaceGeneralPage-D8XOVNeJ.js` | lazy |  | 4.5 | 1.8 | 1.6 |
| `assets/ShiftTimelinePanel-MQA5N5OI.js` | shared |  | 4.2 | 1.6 | 1.4 |
| `assets/useQueries-Ds_94Q4v.js` | shared |  | 4.2 | 1.7 | 1.5 |
| `assets/MyWorkspaceDomainsPage-Cd2xqzlP.js` | lazy |  | 4.1 | 1.9 | 1.6 |
| `assets/ResetPassword-BvROGiAJ.js` | lazy |  | 3.9 | 1.7 | 1.4 |
| `assets/IconToggleLeft-BH_QmCCN.js` | shared |  | 3.7 | 1.0 | 0.9 |
| `assets/CreateProfileScreen-Dgt3WLCL.js` | lazy |  | 3.7 | 1.6 | 1.4 |
| `assets/OAuthCallbackComplete-DwIKdHaC.js` | lazy |  | 3.6 | 1.5 | 1.3 |
| `assets/Offers-BTapr2v6.css` | css |  | 3.6 | 1.0 | 0.8 |
| `assets/PhoneInput-Rkh5BCSq.css` | css |  | 3.1 | 0.7 | 0.6 |
| `assets/BulkActionBar-B-RTcvxQ.js` | shared |  | 3.1 | 1.3 | 1.1 |
| `assets/SetPassword-CjQm7Jtq.js` | lazy |  | 3.1 | 1.4 | 1.2 |
| `assets/ListPresentation-Ic958ju6.css` | css |  | 2.8 | 0.9 | 0.7 |
| `assets/ForgotPassword-CQ7ZnAo2.js` | lazy |  | 2.8 | 1.4 | 1.1 |
| `assets/LoginHandoffLanding-DxlgwAf6.js` | lazy |  | 2.5 | 1.2 | 1.0 |
| `assets/WorkspaceRolesPage-BsPXy-HY.js` | lazy |  | 2.4 | 1.1 | 0.9 |
| `assets/SettingsLayout-CpKqzUnl.js` | lazy |  | 2.3 | 1.0 | 0.9 |
| `assets/Support-MbSM3BJk.js` | lazy |  | 2.1 | 1.0 | 0.8 |
| `assets/ProfilePage-Bg-MgQGO.css` | css |  | 2.1 | 0.7 | 0.5 |
| `assets/SecurityPage-BH1jNtPP.css` | css |  | 2.1 | 0.7 | 0.6 |
| `assets/help-8a-y-71J.css` | css |  | 2.0 | 0.7 | 0.6 |
| `assets/ConfirmEmailChange-D-pJEJCa.js` | lazy |  | 2.0 | 1.0 | 0.8 |
| `assets/useColumnVisibility-BVXkJaGQ.js` | shared |  | 2.0 | 1.0 | 0.9 |
| `assets/RoleEditorMain-D26N6DFp.css` | css |  | 1.9 | 0.6 | 0.5 |
| `assets/AuthSuccess-Cu9JZ6oE.js` | shared |  | 1.9 | 1.0 | 0.9 |
| `assets/AvatarPicker-BEkX1z4x.js` | shared |  | 1.7 | 0.9 | 0.7 |
| `assets/SetupStageList-AQNadUne.js` | shared |  | 1.6 | 0.8 | 0.7 |
| `assets/password-guidance-BEdRWfPs.css` | css |  | 1.5 | 0.6 | 0.5 |
| `assets/SecurityAuthenticationPage-DT_AiQxn.js` | lazy |  | 1.3 | 0.7 | 0.6 |
| `assets/useArchiveRestore-DLxrFqPc.js` | shared |  | 1.1 | 0.7 | 0.6 |
| `assets/Shifts-DEYE77HB.css` | css |  | 1.1 | 0.4 | 0.3 |
| `assets/useRecordSelection-CXqNSDC9.js` | shared |  | 1.1 | 0.5 | 0.5 |
| `assets/reauthReturn-D2lotDSx.js` | shared |  | 1.0 | 0.6 | 0.5 |
| `assets/WorkspaceDomainsPage-CB0P4MkR.js` | lazy |  | 1.0 | 0.6 | 0.5 |
| `assets/rolldown-runtime-Dd404Og2.js` | shared | yes | 1.0 | 0.6 | 0.5 |
| `assets/WorkspaceGeneralPage-BKnNxc0r.js` | lazy |  | 1.0 | 0.4 | 0.4 |
| `assets/Reports-BCsM77CD.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/RecordOpenAction-DdWG_o2B.css` | css |  | 0.8 | 0.4 | 0.3 |
| `assets/prop-types-CiifKM0P.js` | shared |  | 0.8 | 0.5 | 0.4 |
| `assets/IconHeadset-Cqrvr5fI.js` | shared |  | 0.6 | 0.3 | 0.2 |
| `assets/IconCircleDashed-Bja7-wg6.js` | shared |  | 0.6 | 0.3 | 0.2 |
| `assets/IconAdjustments-2D9_g7Zl.js` | shared |  | 0.5 | 0.2 | 0.2 |
| `assets/PhoneInput-xNtZEUaP.js` | lazy |  | 0.4 | 0.3 | 0.2 |
| `assets/IconLayoutKanban-DgTcp4u3.js` | shared |  | 0.4 | 0.2 | 0.2 |
| `assets/NotFound-1LjLRWur.js` | lazy |  | 0.4 | 0.3 | 0.2 |
| `assets/IconClipboardCheck-saNioGa2.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/IconArchiveOff-DQ85Pmf9.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/RecordOpenAction-Bwzi4KMg.js` | shared |  | 0.3 | 0.3 | 0.2 |
| `assets/IconUserExclamation-Dg_WIEy8.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/IconDeviceFloppy-Dbmf9nsW.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/IconDeviceTablet-DmA8NaNl.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/IconShieldCheck-7ewpBdAM.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/ManagedByPlatformAdminNotice-Cfjf3K85.js` | shared |  | 0.3 | 0.2 | 0.2 |
| `assets/SettingsHeaderActions-B0328E5p.js` | shared |  | 0.2 | 0.2 | 0.1 |
| `assets/IconArrowUpRight-Biu8KYta.js` | shared |  | 0.2 | 0.2 | 0.2 |
| `assets/IconMinus-81akeaZJ.js` | shared |  | 0.1 | 0.1 | 0.1 |
| `assets/AiChatPage-B7tBaTbQ.js` | lazy |  | 0.1 | 0.1 | 0.1 |

