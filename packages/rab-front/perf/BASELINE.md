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
