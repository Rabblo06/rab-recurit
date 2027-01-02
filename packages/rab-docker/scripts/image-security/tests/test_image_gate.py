"""Self-tests for image_gate.py's policy logic (no Docker needed): python3 -m unittest discover -s <this dir> -v"""
import contextlib
import io
import json
import os
import posixpath
import re
import sys
import tempfile
import unittest
from unittest import mock

sys.dont_write_bytecode = True  # never leave __pycache__ in the repository
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import image_gate as g  # noqa: E402


def run(argv):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = g.main(argv)
    return rc, out.getvalue()


def result(results, name):
    with open(os.path.join(results, f'{name}.json'), encoding='utf-8') as f:
        return json.load(f)


class Versions(unittest.TestCase):
    def test_semver_order(self):
        order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1',
                 '1.10.0', '2.0.0']
        keys = [g.semver_key(v) for v in order]
        self.assertEqual(keys, sorted(keys))
        self.assertLess(g.semver_key('1.29.0'), g.semver_key('1.30.0'))  # never string comparison
        self.assertLess(g.semver_key('9.0.9'), g.semver_key('10.0.0'))
        with self.assertRaises(ValueError):
            g.semver_key('1.2')

    def test_numeric_version(self):
        self.assertEqual(g.numeric_version('156.0.8078.79-r0'), (156, 0, 8078, 79))
        self.assertLess(g.numeric_version('156.0.999.1'), g.numeric_version('156.0.8078.79'))
        self.assertLess(g.numeric_version('24.9.0'), g.numeric_version('24.22.1'))
        for bad in ('', 'latest', '156.x', '156'):
            with self.assertRaises(ValueError):
                g.numeric_version(bad)

    def test_npm_floor_spec(self):
        self.assertEqual(g.parse_npm_floor('prismjs@1.30.0'), ('prismjs', '1.30.0'))
        self.assertEqual(g.parse_npm_floor('@opentelemetry/core@2.8.0'), ('@opentelemetry/core', '2.8.0'))
        for bad in ('prismjs', 'prismjs@^1.30.0', 'prismjs@1.30', '*@1.0.0'):
            with self.assertRaises(ValueError):
                g.parse_npm_floor(bad)

    def test_name_matches(self):
        self.assertTrue(g.name_matches('@jest/core', ['@jest/*']))
        self.assertFalse(g.name_matches('@jestx/core', ['@jest/*']))
        self.assertTrue(g.name_matches('jest', ['jest']))
        self.assertFalse(g.name_matches('jest-worker', ['jest']))
        # P5: a trailing * is a plain prefix too (OS package families, per-platform binaries)
        self.assertTrue(g.name_matches('ffmpeg-libavcodec', ['ffmpeg-*']))
        self.assertTrue(g.name_matches('chromium-swiftshader', ['chromium', 'chromium-*']))
        self.assertTrue(g.name_matches('chromium', ['chromium', 'chromium-*']))
        self.assertFalse(g.name_matches('chromium-bidix', ['chromium-bidi']))
        self.assertFalse(g.name_matches('libxml2-utils', ['libxml2']))


class P5NoBrowser(unittest.TestCase):
    """P5: Chromium, Playwright and the OS packages only Chromium pulled in must never return to a runtime image."""

    BROWSER_APK = ['chromium', 'chromium-swiftshader', 'nss', 'ffmpeg-libavcodec', 'ffmpeg-libavformat',
                   'ffmpeg-libavutil', 'ffmpeg-libswresample', 'libsndfile', 'alsa-lib', 'libpulse', 'glib', 'libxml2',
                   'cups-libs', 'cjson', 'librist', 'harfbuzz', 'fontconfig', 'font-noto', 'ttf-liberation']
    BROWSER_NPM = ['playwright', 'playwright-core', 'chromium-bidi', '@playwright/test']
    # Present in the node:24-alpine base / API image today: must stay allowed, or every build would fail.
    BASE_APK = ['musl', 'busybox', 'alpine-baselayout', 'apk-tools', 'libgcc', 'libstdc++', 'tini', 'zlib',
                'libcrypto3', 'libssl3', 'ca-certificates-bundle']

    def test_every_role_forbids_the_browser_stack(self):
        for role, rp in g.policy()['roles'].items():
            for n in self.BROWSER_APK:
                self.assertTrue(g.name_matches(n, rp['forbidden_apk']), f'{role}: apk {n} not forbidden')
            for n in self.BASE_APK:
                self.assertFalse(g.name_matches(n, rp['forbidden_apk']), f'{role}: base apk {n} must stay allowed')
            for n in self.BROWSER_NPM:
                self.assertTrue(g.name_matches(n, rp['forbidden_npm']), f'{role}: npm {n} not forbidden')
            # D5/T2: the runtime helper library fontkit needs stays allowed
            self.assertFalse(g.name_matches('@swc/helpers', rp['forbidden_npm']), role)
            for n in ('chromium', 'playwright', 'playwright-core'):
                self.assertIn(n, rp['sbom_must_not_include'], role)
            self.assertIn('apk-absent:chromium', rp['floors_checks'], role)
            self.assertNotIn('apk-required:chromium', rp['floors_checks'], role)
            self.assertNotIn('chromium_binary', rp, role)
        self.assertTrue(g.policy()['roles']['image']['pdf_render'])
        # O1: ONE role (the merge of api + worker); the merge kept every Worker check.
        self.assertEqual(sorted(g.policy()['roles']), ['image'])
        self.assertGreaterEqual(g.policy()['roles']['image']['min_sbom_packages'], 300)
        self.assertNotIn('/usr/lib/chromium', g.policy()['filesystem']['code_paths'])
        self.assertNotIn('MIN_CHROMIUM_VERSION', g.policy()['provenance']['allowed_build_args'])

    def test_static_refuses_a_chromium_floor_or_a_missing_forbidden_list(self):
        values, _, _ = g.read_floors()
        self.assertNotIn('MIN_CHROMIUM_VERSION', values)
        d = tempfile.mkdtemp()
        floors = os.path.join(d, 'security-floors.env')
        with open(g.FLOORS_ENV, encoding='utf-8') as f, open(floors, 'w', encoding='utf-8') as o:
            o.write(f.read() + 'MIN_CHROMIUM_VERSION=156.0.8078.79-r0\n')
        with mock.patch.object(g, 'FLOORS_ENV', floors):
            rc, _ = run(['--mode', 'pr', '--results', d, 'static'])
        self.assertEqual(rc, 1)
        self.assertTrue(any('MIN_CHROMIUM_VERSION is retired' in f for f in result(d, 'static')['fails']))
        pol = g.policy()
        del pol['roles']['image']['forbidden_apk']
        pol['roles']['image']['floors_checks'] = ['node', 'alpine']
        d = tempfile.mkdtemp()
        with mock.patch.object(g, 'policy', lambda: pol):
            rc, _ = run(['--mode', 'pr', '--results', d, 'static'])
        fails = result(d, 'static')['fails']
        self.assertEqual(rc, 1)
        self.assertTrue(any('image: forbidden_apk must be a non-empty list' in f for f in fails), fails)
        self.assertTrue(any('image: floors_checks must include apk-absent:chromium' in f for f in fails), fails)

    def test_pdf_gate_refuses_a_role_without_pdf_render(self):
        # O1: the one image renders PDFs; a role that does not (none exists today) is refused before anything runs.
        pol = g.policy()
        pol['roles']['nopdf'] = dict(pol['roles']['image'], pdf_render=False)
        d = tempfile.mkdtemp()
        with mock.patch.object(g, 'policy', lambda: pol):
            rc, _ = run(['--mode', 'pr', '--results', d, 'pdf', 'nopdf', 'crewflow-gate/image:none'])
        self.assertEqual(rc, 1)
        self.assertTrue(any('does not render PDFs' in f for f in result(d, 'nopdf-pdf')['fails']))

    def test_pdf_gate_uses_the_worker_jobs_contract(self):
        # O1: no launcher. The render runs as the Worker runs in the production compose: uid 1000, HOME=/nonexistent,
        # TMPDIR and XDG caches on the jobs tmpfs, and the per-instance heartbeat file.
        self.assertEqual((g.WORKER_JOBS_UID, g.WORKER_JOBS_GID), (1000, 1000))
        self.assertEqual(g.WORKER_JOBS_ENV['HOME'], '/nonexistent')
        self.assertTrue(g.WORKER_JOBS_ENV['TMPDIR'].startswith('/tmp/crewflow-jobs'))
        self.assertTrue(all(v.startswith('/tmp/crewflow-jobs') for k, v in g.WORKER_JOBS_ENV.items() if k.startswith('XDG_')))
        self.assertEqual(g.WORKER_JOBS_ENV['CREWFLOW_INSTANCE_HEALTH_FILE'], '/run/crewflow-health/jobs/heartbeat.json')


class Decisions(unittest.TestCase):
    base = {'id': 'CVE-2026-67215', 'packages': ['cjson'], 'images': ['image'], 'decision': 'accepted-risk',
            'owner_decision_ref': 'OWNER-2026-11-10-1', 'decided_by': 'owner', 'decided_on': '2026-11-10',
            'expires': '2027-02-10', 'justification': 'unreachable: librist only'}

    def check(self, entries, today='2026-11-20'):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'decisions.json')
            with open(path, 'w') as f:
                json.dump({'schema': 1, 'decisions': entries}, f)
            c = g.Check('t', 'pr', None)
            with mock.patch.object(g, 'DECISIONS_FILE', path), \
                    mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': today, 'GITHUB_ACTIONS': ''}):
                valid = g.validate_decisions(c)
            return valid, c

    def test_valid(self):
        valid, c = self.check([self.base])
        self.assertEqual(len(valid), 1)
        self.assertEqual(c.fails, [])

    def test_expired_fails(self):
        valid, c = self.check([self.base], today='2027-02-11')
        self.assertEqual(valid, [])
        self.assertTrue(any('EXPIRED' in m for m in c.fails))

    def test_too_long_fails(self):
        valid, c = self.check([dict(self.base, expires='2027-06-01')])
        self.assertEqual(valid, [])
        self.assertTrue(c.fails)

    def test_wildcards_and_missing_fields_fail(self):
        for bad in (dict(self.base, id='CVE-*'), dict(self.base, packages=['ffmpeg-*']), dict(self.base, packages='cjson'),
                    dict(self.base, owner_decision_ref=''), dict(self.base, images=['api', 'all']),
                    dict(self.base, decision='ignore')):
            valid, c = self.check([bad])
            self.assertEqual(valid, [], bad)
            self.assertTrue(c.fails, bad)

    def test_today_override_refused_in_release_mode_and_in_ci(self):
        # review F4: the self-test date override can never move an expiry in a real gate run
        with mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': '2030-01-01', 'GITHUB_ACTIONS': ''}):
            with self.assertRaises(RuntimeError):
                g.today('release')
            self.assertEqual(g.today('pr'), g.dt.date(2030, 1, 1))
        with mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': '2030-01-01', 'GITHUB_ACTIONS': 'true'}):
            with self.assertRaises(RuntimeError):
                g.today('pr')
        d = tempfile.mkdtemp()
        with mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': '2030-01-01', 'GITHUB_ACTIONS': ''}):
            rc, out = run(['--mode', 'release', '--results', d, 'static'])
        self.assertEqual(rc, 1)
        self.assertTrue(any('refused' in m for m in result(d, 'static')['fails']))

    def test_committed_register_is_valid(self):
        # Structure only: a fix-unpublished entry is checked against a stand-in index in which its fix is absent. The
        # real per-architecture index check runs in the static job on every PR (FixUnpublished below tests it).
        reg = g.load_json(g.DECISIONS_FILE)
        stand_in = {p: ['0.0.0-r0'] for d in reg['decisions'] if d.get('decision') == 'fix-unpublished'
                    for p in d['packages']}
        c = g.Check('t', 'release', None)
        with mock.patch.object(g, 'load_apkindex', return_value=stand_in):
            g.validate_decisions(c)
        self.assertEqual(c.fails, [])

    def test_future_decision_date_fails(self):
        valid, c = self.check([dict(self.base, decided_on='2030-01-01', expires='2030-06-30')])
        self.assertEqual(valid, [])
        self.assertTrue(any('in the future' in m for m in c.fails))


def trivy_doc(vulns):
    return {'Metadata': {'ImageID': 'sha256:x'}, 'Results': [{'Type': 'alpine', 'Vulnerabilities': vulns}]}


def grype_doc(matches):
    return {'matches': matches}


def utc_today():
    return g.dt.datetime.now(g.dt.timezone.utc).date()


class Vulns(unittest.TestCase):
    def evaluate(self, mode, trivy=(), grype=(), apk=None, decisions=(), watch=None, today=None):
        # pr mode pins IMAGE_GATE_TODAY; release mode always reads the real UTC date. Both must see the same day as
        # decision() below, or a decision dated relative to the real clock drifts past a fixed pin (it did: a pin of
        # 2026-11-20 made every decision() entry "decided in the future" from 2026-12-01 on).
        today = today or utc_today().isoformat()
        d = tempfile.mkdtemp()
        with open(os.path.join(d, 'image-trivy-vuln.json'), 'w') as f:
            json.dump(trivy_doc(list(trivy)), f)
        with open(os.path.join(d, 'image-grype.json'), 'w') as f:
            json.dump(grype_doc(list(grype)), f)
        with open(os.path.join(d, 'image-apk.json'), 'w') as f:
            json.dump(apk or {}, f)
        dec = os.path.join(d, 'dec.json')
        with open(dec, 'w') as f:
            json.dump({'schema': 1, 'decisions': list(decisions)}, f)
        wl = os.path.join(d, 'wl.json')
        with open(wl, 'w') as f:
            json.dump({'schema': 1, 'advisories': watch or []}, f)
        with mock.patch.object(g, 'DECISIONS_FILE', dec), mock.patch.object(g, 'WATCHLIST_FILE', wl), \
                mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': today if mode == 'pr' else '', 'GITHUB_ACTIONS': ''}):
            rc, out = run((['--mode', mode] if mode else []) + ['--results', d, 'vulns', 'image'])
        return rc, result(d, 'image-vulns'), out

    fixable_high = {'VulnerabilityID': 'CVE-2026-1', 'PkgName': 'libexpat', 'InstalledVersion': '2.9.0-r0',
                    'FixedVersion': '2.10.0-r0', 'Severity': 'HIGH', 'Status': 'fixed'}
    unfixed_grype = {'vulnerability': {'id': 'CVE-2026-20002', 'severity': 'Critical', 'fix': {'state': 'unknown'}},
                     'artifact': {'name': 'glib', 'version': '2.88.1-r1', 'type': 'apk'}, 'relatedVulnerabilities': []}

    def test_fixable_high_fails_in_every_mode(self):
        for mode in ('pr', 'release'):
            rc, r, _ = self.evaluate(mode, trivy=[self.fixable_high])
            self.assertEqual((rc, r['status']), (1, 'FAIL'), mode)

    def test_unfixed_critical_holds_on_pr_and_fails_release(self):
        rc, r, _ = self.evaluate('pr', grype=[self.unfixed_grype])
        self.assertEqual((rc, r['status']), (0, 'HOLD'))
        rc, r, _ = self.evaluate('release', grype=[self.unfixed_grype])
        self.assertEqual((rc, r['status']), (1, 'FAIL'))

    @staticmethod
    def decision(cve, pkg, decided_days_ago=10, valid_days=60, kind='accepted-risk'):
        now = utc_today()
        return {'id': cve, 'packages': [pkg], 'images': ['image'], 'decision': kind, 'owner_decision_ref': 'OWNER-1',
                'decided_by': 'owner', 'decided_on': (now - g.dt.timedelta(days=decided_days_ago)).isoformat(),
                'expires': (now - g.dt.timedelta(days=decided_days_ago) + g.dt.timedelta(days=valid_days)).isoformat(),
                'justification': 'x'}

    def test_owner_decision_covers_one_advisory_and_package_only(self):
        dec = self.decision('CVE-2026-20002', 'glib')
        rc, r, _ = self.evaluate('release', grype=[self.unfixed_grype], decisions=[dec])
        self.assertEqual((rc, r['status']), (0, 'PASS'))
        other = dict(self.unfixed_grype, artifact={'name': 'glib-dev', 'version': '1', 'type': 'apk'})
        rc, r, _ = self.evaluate('release', grype=[self.unfixed_grype, other], decisions=[dec])
        self.assertEqual(r['status'], 'FAIL')
        expired = self.decision('CVE-2026-20002', 'glib', decided_days_ago=100, valid_days=90)
        rc, r, _ = self.evaluate('release', grype=[self.unfixed_grype], decisions=[expired])
        self.assertEqual(r['status'], 'FAIL')  # expired decision: finding undecided again + register failure

    def test_fixable_high_fails_even_with_a_valid_decision(self):
        # review F3: a register entry can never clear a finding that has a fixed version
        for kind in ('accepted-risk', 'not-affected', 'false-positive'):
            dec = self.decision('CVE-2026-10001', 'libexpat', kind=kind)
            finding = dict(self.fixable_high, VulnerabilityID='CVE-2026-10001')
            for mode in ('pr', 'release'):
                rc, r, _ = self.evaluate(mode, trivy=[finding], decisions=[dec])
                self.assertEqual((rc, r['status']), (1, 'FAIL'), (kind, mode))
                self.assertTrue(any('1 valid owner risk decision' in m for m in r['infos']), r['infos'])
                self.assertTrue(any('fixable HIGH CVE-2026-10001' in m for m in r['fails']), r['fails'])
                self.assertTrue(any('IGNORED' in m for m in r['infos']), r['infos'])

    def test_default_mode_is_release(self):
        rc, r, _ = self.evaluate(None, grype=[self.unfixed_grype])
        self.assertEqual((rc, r['status'], r['mode']), (1, 'FAIL', 'release'))

    def test_medium_is_reported_not_blocking(self):
        med = dict(self.fixable_high, Severity='MEDIUM')
        rc, r, _ = self.evaluate('release', trivy=[med])
        self.assertEqual((rc, r['status']), (0, 'PASS'))
        self.assertEqual(r['data']['counts'], {'MEDIUM': 1})

    def test_watch_list_adds_scanner_blind_finding(self):
        wl = [{'id': 'CVE-2026-86140', 'severity': 'High', 'packages': ['libxml2'], 'affected_versions': ['2.13.9-r2']}]
        rc, r, _ = self.evaluate('pr', apk={'libxml2': '2.13.9-r2'}, watch=wl)
        self.assertEqual(r['status'], 'HOLD')
        self.assertEqual(r['data']['distinct_high_critical'], ['CVE-2026-86140'])
        rc, r, _ = self.evaluate('release', apk={'libxml2': '2.13.9-r2'}, watch=wl)
        self.assertEqual(r['status'], 'FAIL')
        rc, r, _ = self.evaluate('pr', apk={'libxml2': '2.15.4-r0'}, watch=wl)  # version moved: re-verify
        self.assertEqual(r['status'], 'HOLD')
        self.assertTrue(any('re-verify' in h for h in r['holds']))
        rc, r, _ = self.evaluate('release', apk={}, watch=wl)  # not installed (API image): nothing
        self.assertEqual(r['status'], 'PASS')

    def test_scanner_aliases_merge(self):
        t = {'VulnerabilityID': 'CVE-2026-9', 'PkgName': 'glob', 'InstalledVersion': '10.5.0', 'FixedVersion': '',
             'Severity': 'HIGH'}
        gm = {'vulnerability': {'id': 'GHSA-aaaa-bbbb-cccc', 'severity': 'High',
                                'fix': {'state': 'fixed', 'versions': ['14.0.2']}},
              'artifact': {'name': 'glob', 'version': '10.5.0', 'type': 'npm'},
              'relatedVulnerabilities': [{'id': 'CVE-2026-9'}]}
        rc, r, _ = self.evaluate('pr', trivy=[t], grype=[gm])
        rows = r['data']['findings']
        self.assertEqual(len(rows), 1)  # one advisory, reported by both scanners
        self.assertEqual(rows[0]['scanners'], ['grype', 'trivy'])
        self.assertTrue(rows[0]['fixable'])  # either scanner knowing a fix makes it fixable
        self.assertEqual(r['status'], 'FAIL')


class FixUnpublished(unittest.TestCase):
    """Owner decision 2026-12-18 (#427): 'fix-unpublished' is the only decision that may cover a FIXABLE finding, and only
    on the listed platform, for at most 14 days, while the fixed Alpine release is missing from that platform's index.
    It fails the gate the moment the fix is published, and whenever that cannot be verified (fail closed)."""

    finding = {'VulnerabilityID': 'CVE-2026-38754', 'PkgName': 'busybox', 'InstalledVersion': '1.37.0-r32',
               'FixedVersion': '1.37.0-r33', 'Severity': 'HIGH', 'Status': 'fixed'}
    unpublished = {'busybox': ['1.37.0-r32']}
    published = {'busybox': ['1.37.0-r32', '1.37.0-r33']}

    @staticmethod
    def decision(days=14, **over):
        start = utc_today() - g.dt.timedelta(days=1)
        d = {'id': 'CVE-2026-38754', 'packages': ['busybox'], 'images': ['image'], 'platforms': ['linux/arm64'],
             'decision': 'fix-unpublished', 'fixed_version': '1.37.0-r33', 'owner_decision_ref': 'OWNER-1',
             'decided_by': 'owner', 'decided_on': start.isoformat(),
             'expires': (start + g.dt.timedelta(days=days)).isoformat(), 'justification': 'x'}
        d.update(over)
        return d

    def evaluate(self, mode, decisions, index=None, platform='linux/arm64', trivy=None, index_error=None):
        today = utc_today().isoformat()
        d = tempfile.mkdtemp()
        with open(os.path.join(d, 'image-trivy-vuln.json'), 'w') as f:
            json.dump(trivy_doc(trivy or [self.finding]), f)
        with open(os.path.join(d, 'image-grype.json'), 'w') as f:
            json.dump(grype_doc([]), f)
        with open(os.path.join(d, 'image-apk.json'), 'w') as f:
            json.dump({}, f)
        dec = os.path.join(d, 'dec.json')
        with open(dec, 'w') as f:
            json.dump({'schema': 1, 'decisions': list(decisions)}, f)
        wl = os.path.join(d, 'wl.json')
        with open(wl, 'w') as f:
            json.dump({'schema': 1, 'advisories': []}, f)
        loader = mock.Mock(return_value=self.unpublished if index is None else index, side_effect=index_error)
        argv = ['--mode', mode, '--results', d, 'vulns', 'image'] + (['--platform', platform] if platform else [])
        with mock.patch.object(g, 'DECISIONS_FILE', dec), mock.patch.object(g, 'WATCHLIST_FILE', wl), \
                mock.patch.object(g, 'load_apkindex', loader), \
                mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': today if mode == 'pr' else '', 'GITHUB_ACTIONS': ''}):
            rc, out = run(argv)
        return rc, result(d, 'image-vulns'), loader

    def test_apk_version_key(self):
        self.assertLess(g.apk_version_key('1.37.0-r32'), g.apk_version_key('1.37.0-r33'))
        self.assertLess(g.apk_version_key('1.37.0-r35'), g.apk_version_key('1.38.0-r0'))
        self.assertLess(g.apk_version_key('1.9.0-r9'), g.apk_version_key('1.10.0-r0'))  # never string comparison
        for bad in ('1.37.0', '1.37.0_rc1-r0', 'latest', ''):
            with self.assertRaises(ValueError):
                g.apk_version_key(bad)

    def test_covers_the_fixable_finding_on_arm64_while_unpublished(self):
        for mode in ('pr', 'release'):
            rc, r, loader = self.evaluate(mode, [self.decision()])
            self.assertEqual((rc, r['status']), (0, 'PASS'), (mode, r['fails']))
            self.assertTrue(r['data']['findings'][0]['verdict'].startswith('decided (fix-unpublished on linux/arm64'))
            loader.assert_called_with('v3.24', 'aarch64')  # the image's own branch and architecture

    def test_never_covers_amd64_or_a_job_without_a_platform(self):
        for platform in ('linux/amd64', None):
            rc, r, _ = self.evaluate('pr', [self.decision()], platform=platform)
            self.assertEqual((rc, r['status']), (1, 'FAIL'), platform)
            self.assertTrue(any('fixable HIGH CVE-2026-38754' in m for m in r['fails']), r['fails'])

    def test_fails_once_the_fix_is_published(self):
        rc, r, _ = self.evaluate('pr', [self.decision()], index=self.published)
        self.assertEqual((rc, r['status']), (1, 'FAIL'))
        self.assertTrue(any('PUBLISHED for linux/arm64' in m for m in r['fails']), r['fails'])
        self.assertTrue(any('fixable HIGH CVE-2026-38754' in m for m in r['fails']), r['fails'])

    def test_static_fails_once_the_fix_is_published(self):
        for index, fails in ((self.unpublished, False), (self.published, True)):
            d = tempfile.mkdtemp()
            dec = os.path.join(d, 'dec.json')
            with open(dec, 'w') as f:
                json.dump({'schema': 1, 'decisions': [self.decision()]}, f)
            with mock.patch.object(g, 'DECISIONS_FILE', dec), \
                    mock.patch.object(g, 'load_apkindex', mock.Mock(return_value=index)), \
                    mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': '', 'GITHUB_ACTIONS': ''}):
                run(['--mode', 'pr', '--results', d, 'static'])
            published = [m for m in result(d, 'static')['fails'] if 'PUBLISHED' in m]
            self.assertEqual(bool(published), fails, result(d, 'static')['fails'])

    def test_needs_platforms(self):
        for bad in (self.decision(platforms=None), self.decision(platforms=[]), self.decision(platforms=['linux/s390x'])):
            if bad['platforms'] is None:
                del bad['platforms']
            rc, r, _ = self.evaluate('pr', [bad])
            self.assertEqual((rc, r['status']), (1, 'FAIL'), bad)
            self.assertTrue(any('platforms' in m for m in r['fails']), r['fails'])

    def test_at_most_14_days(self):
        rc, r, _ = self.evaluate('pr', [self.decision(days=14)])
        self.assertEqual(r['status'], 'PASS')
        rc, r, _ = self.evaluate('pr', [self.decision(days=15)])
        self.assertEqual((rc, r['status']), (1, 'FAIL'))
        self.assertTrue(any('within 14 days' in m for m in r['fails']), r['fails'])

    def test_fails_closed_when_the_index_cannot_be_read(self):
        rc, r, _ = self.evaluate('pr', [self.decision()], index_error=OSError('network down'))
        self.assertEqual((rc, r['status']), (1, 'FAIL'))
        self.assertTrue(any('cannot verify' in m for m in r['fails']), r['fails'])
        rc, r, _ = self.evaluate('pr', [self.decision()], index={'musl': ['1.2.5-r0']})  # package absent
        self.assertEqual((rc, r['status']), (1, 'FAIL'))
        self.assertTrue(any('not in the Alpine' in m for m in r['fails']), r['fails'])
        rc, r, _ = self.evaluate('pr', [self.decision()], index={'busybox': ['1.37.0_git1-r0']})  # not comparable
        self.assertEqual((rc, r['status']), (1, 'FAIL'))

    def test_fixed_version_must_be_one_the_scanner_reports(self):
        rc, r, _ = self.evaluate('pr', [self.decision(fixed_version='1.37.0-r35')])
        self.assertEqual((rc, r['status']), (1, 'FAIL'))
        self.assertTrue(any('fixable HIGH CVE-2026-38754' in m for m in r['fails']), r['fails'])
        rc, r, _ = self.evaluate('pr', [self.decision(fixed_version='')])
        self.assertEqual((rc, r['status']), (1, 'FAIL'))

    def test_installed_must_be_below_the_fix(self):
        at_fix = dict(self.finding, InstalledVersion='1.37.0-r33')
        rc, r, _ = self.evaluate('pr', [self.decision()], trivy=[at_fix])
        self.assertEqual((rc, r['status']), (1, 'FAIL'))

    def test_missing_or_empty_expiry_or_statement_and_expired_entries_fail(self):
        # The CI step the owner asked for (19 Dec) already exists: validate_decisions() runs in the static job on every
        # PR and in every image job. This pins it for fix-unpublished entries.
        bad = []
        for field in ('expires', 'justification'):
            missing = self.decision()
            del missing[field]
            bad += [missing, self.decision(**{field: ''})]
        expired = self.decision(decided_on=(utc_today() - g.dt.timedelta(days=20)).isoformat(),
                                expires=(utc_today() - g.dt.timedelta(days=6)).isoformat())
        for entry in bad + [expired]:
            c = g.Check('t', 'pr', None)
            with tempfile.TemporaryDirectory() as d:
                path = os.path.join(d, 'decisions.json')
                with open(path, 'w') as f:
                    json.dump({'schema': 1, 'decisions': [entry]}, f)
                with mock.patch.object(g, 'DECISIONS_FILE', path), \
                        mock.patch.object(g, 'load_apkindex', mock.Mock(return_value=self.unpublished)), \
                        mock.patch.dict(os.environ, {'IMAGE_GATE_TODAY': utc_today().isoformat(), 'GITHUB_ACTIONS': ''}):
                    valid = g.validate_decisions(c)
            self.assertEqual(valid, [], entry)
            self.assertTrue(any(('missing' in m or 'EXPIRED' in m) for m in c.fails), c.fails)

    def test_f3_unchanged_for_every_other_type_even_platform_scoped(self):
        for kind in ('accepted-risk', 'not-affected', 'false-positive'):
            dec = self.decision(decision=kind)
            del dec['fixed_version']
            rc, r, _ = self.evaluate('pr', [dec])
            self.assertEqual((rc, r['status']), (1, 'FAIL'), kind)
            self.assertTrue(any('IGNORED' in m for m in r['infos']), r['infos'])


class Dockerfiles(unittest.TestCase):
    def pins(self, text, name='packages/rab-docker/rab/Dockerfile'):
        d = tempfile.mkdtemp()
        os.makedirs(os.path.join(d, os.path.dirname(name)))
        with open(os.path.join(d, name), 'w') as f:
            f.write(text)
        c = g.Check('t', 'pr', None)
        with mock.patch.object(g, 'REPO', d):
            g.check_dockerfile_pins(c, [name])
        return c

    digest = '@sha256:' + 'a' * 64

    def test_pinned_and_stages_pass(self):
        c = self.pins(f'# syntax=docker/dockerfile:1{self.digest}\nFROM node:24-alpine{self.digest} AS base\n'
                      'FROM base AS build\nCOPY --from=build /a /b\nFROM base\n')
        self.assertEqual((c.fails, c.holds), ([], []))

    def test_unpinned_from_fails(self):
        for line in ('FROM node:24-alpine', 'FROM node@sha256:abc', 'FROM --platform=$BUILDPLATFORM node:24',
                     'FROM ${BASE}'):
            self.assertTrue(self.pins(f'{line}\n').fails, line)

    def test_unpinned_copy_from_and_remote_add_fail(self):
        self.assertTrue(self.pins(f'FROM a{self.digest}\nCOPY --from=busybox:latest /bin/sh /x\n').fails)
        self.assertTrue(self.pins(f'FROM a{self.digest}\nADD https://example.com/x /x\n').fails)

    def test_unpinned_frontend_holds(self):
        c = self.pins(f'# syntax=docker/dockerfile:1\nFROM a{self.digest}\n')
        self.assertEqual(c.fails, [])
        self.assertEqual(len(c.holds), 1)
        self.assertEqual(c.status, 'HOLD')
        c.mode = 'release'
        self.assertEqual(c.status, 'FAIL')

    def test_no_arg_base_is_allowed_any_more(self):
        # O1: the Worker is no longer built FROM the API image, so policy.json allows no ARG-based FROM at all; the former
        # Worker Dockerfile's `FROM ${CREWFLOW_BASE_IMAGE}` is refused wherever it appears (stricter than before).
        self.assertEqual(g.policy()['dockerfiles']['arg_base_images'], {})
        for name in ('packages/rab-docker/rab/Dockerfile', 'packages/rab-docker/rab/Dockerfile.worker-bundle'):
            c = self.pins('ARG CREWFLOW_BASE_IMAGE\nFROM ${CREWFLOW_BASE_IMAGE}\n', name)
            self.assertTrue(c.fails, name)


class FinalStageCopyModes(unittest.TestCase):
    """The image's final gate refuses group/other-writable files under /app. A COPY keeps the source's mode, so a file that
    comes (directly or through the `build` stage's COPYs) from the build context carries the host checkout's umask: 0664 on a
    server with umask 0002, and the build fails there although nothing is wrong with the code. Every COPY of the final stage
    must therefore either set its mode (--chmod without a group/other write bit) or copy a path that an earlier stage
    normalised with `-perm /022 -exec chmod go-w` (the dist folders and the two node_modules trees)."""

    DOCKERFILE = os.path.join(g.REPO, 'packages', 'rab-docker', 'rab', 'Dockerfile')
    # stage -> source paths (fnmatch patterns) that stage itself strips of group/other write bits before they are copied
    NORMALISED = {
        'runtime-modules': ['/app/node_modules'],
        'worker-modules': ['/worker-delta/node_modules/'],
        'build': ['/app/packages/rab-server/dist', '/app/packages/rab-worker/dist', '/app/packages/rab-shared/dist-cjs',
                  '/app/packages/rab-emails/dist'],
    }

    @staticmethod
    def stages(path):
        stages, name = {}, None
        for _, ins in g.dockerfile_instructions(path):
            word = ins.split(None, 1)[0].upper()
            if word == 'FROM':
                m = re.search(r'\sAS\s+(\S+)\s*$', ins, re.I)
                name = m[1] if m else f'stage{len(stages)}'
                stages[name] = []
            elif name is not None:
                stages[name].append(ins)
        return stages

    @staticmethod
    def ancestors(path):
        out = set()
        while path not in ('/', ''):
            out.add(path)
            path = posixpath.dirname(path)
        return out

    @staticmethod
    def copy_problems(stages, final):
        import fnmatch
        problems, created = [], {'/app'}  # WORKDIR /app
        for ins in stages[final]:
            parts = ins.split()
            if parts[0].upper() not in ('COPY', 'ADD'):
                continue
            flags = {k: v for k, _, v in (p[2:].partition('=') for p in parts[1:] if p.startswith('--'))}
            sources = [p for p in parts[1:] if not p.startswith('--')][:-1]
            dest = posixpath.normpath(posixpath.join('/app', parts[-1]))
            if 'chmod' in flags:
                if not re.fullmatch(r'0?[0-7]{3}', flags['chmod']) or int(flags['chmod'], 8) & 0o022:
                    problems.append(f'{ins}: --chmod must be octal without a group/other write bit')
                # BuildKit gives the parent directories a --chmod COPY to a FILE destination creates implicitly the same
                # mode: 0644 left /app/packages/* without the search bit, untraversable for the non-root runtime user
                # (measured 2026-11-14). A directory destination (trailing '/', e.g. /opt/crewflow-bundle/) is created
                # 0755 (measured), so only file destinations must land in a directory an earlier COPY created.
                if not parts[-1].endswith('/') and posixpath.dirname(dest) not in created:
                    problems.append(f'{ins}: --chmod COPY into {posixpath.dirname(dest)}, a directory no earlier COPY '
                                    'created')
                continue
            created.update(FinalStageCopyModes.ancestors(dest))
            allowed = FinalStageCopyModes.NORMALISED.get(flags.get('from') or '', [])
            for src in sources:
                if not any(fnmatch.fnmatchcase(src, pat) for pat in allowed):
                    problems.append(f'{ins}: {src} keeps its source mode (host umask) and has no --chmod')
        return problems

    def test_every_final_stage_copy_has_a_umask_independent_mode(self):
        stages = self.stages(self.DOCKERFILE)
        final = list(stages)[-1]
        self.assertEqual(final, 'rab')  # the image is the LAST stage (OpenShip/Render cannot pass --target)
        self.assertEqual(self.copy_problems(stages, final), [])

    def test_normalising_stages_still_clear_group_other_write_bits(self):
        stages = self.stages(self.DOCKERFILE)
        for stage in self.NORMALISED:
            self.assertRegex('\n'.join(stages[stage]), r'-perm /022 -exec chmod go-w', stage)
        dists = re.search(r'dists="([^"]+)"', '\n'.join(stages['build']))
        self.assertIsNotNone(dists)
        self.assertEqual(sorted('/app/' + d for d in dists[1].split()), sorted(self.NORMALISED['build']))

    def test_the_rule_refuses_a_chmod_copy_that_creates_its_directory(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, 'Dockerfile')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('FROM a AS build\nRUN true\nFROM a AS rab\n'
                    'COPY --from=build --chmod=0644 /app/package.json ./package.json\n'
                    'COPY --from=build --chmod=0644 /app/packages/rab-worker/package.json ./packages/rab-worker/package.json\n'
                    'COPY --from=build /app/packages/rab-server/dist ./packages/rab-server/dist\n'
                    'COPY --from=build --chmod=0644 /app/packages/rab-server/package.json ./packages/rab-server/package.json\n')
        problems = self.copy_problems(self.stages(path), 'rab')
        self.assertEqual(len(problems), 1, problems)
        self.assertIn('into /app/packages/rab-worker, a directory no earlier COPY created', problems[0])

    def test_the_final_gate_itself_is_unchanged_and_strict(self):
        text = '\n'.join(self.stages(self.DOCKERFILE)['rab'])
        self.assertIn('bad="$(find /app -path /app/storage -prune -o ! -type l \\( ! -user 0 -o ! -group 0 -o -perm /022 \\) '
                      '-print | head -n 20)"', text)
        self.assertNotRegex(text, r'chmod -R')  # modes are set per COPY, never by rewriting the whole tree

    def test_the_rule_refuses_a_host_file_copied_without_chmod(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, 'Dockerfile')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('FROM a AS build\nRUN true\nFROM a AS rab\n'
                    'COPY --from=build /app/package.json ./package.json\n'
                    'COPY --from=build --chmod=0664 /app/x.json ./x.json\n'
                    'COPY --chmod=0555 run.sh ./run.sh\n'
                    'COPY --from=build /app/packages/rab-server/dist ./packages/rab-server/dist\n'
                    'COPY host-file.txt ./host-file.txt\n')
        problems = self.copy_problems(self.stages(path), 'rab')
        self.assertEqual(len(problems), 3, problems)
        self.assertIn('/app/package.json keeps its source mode', problems[0])
        self.assertIn('--chmod must be octal without a group/other write bit', problems[1])
        self.assertIn('host-file.txt keeps its source mode', problems[2])


class Summary(unittest.TestCase):
    def test_missing_result_is_a_failure(self):
        d = tempfile.mkdtemp()
        with contextlib.redirect_stdout(io.StringIO()):
            g.Check('a', 'pr', d).finish()
        rc, out = run(['--mode', 'pr', '--results', d, 'summary', '--expected', 'a,b'])
        self.assertEqual(rc, 1)
        self.assertIn('NOT RUN = FAIL', out)

    def test_hold_passes_pr_summary_but_not_release(self):
        d = tempfile.mkdtemp()
        c = g.Check('a', 'pr', d)
        c.hold('x')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(c.finish(), 0)
        self.assertEqual(run(['--mode', 'pr', '--results', d, 'summary', '--expected', 'a'])[0], 0)
        c = g.Check('a', 'release', d)
        c.hold('x')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(c.finish(), 1)
        self.assertEqual(run(['--mode', 'release', '--results', d, 'summary', '--expected', 'a'])[0], 1)


    def test_unexpected_error_fails_closed(self):
        d = tempfile.mkdtemp()
        rc, out = run(['--mode', 'pr', '--results', d, 'vulns', 'image'])  # no scanner output at all
        self.assertEqual(rc, 1)
        self.assertEqual(result(d, 'image-vulns')['status'], 'FAIL')


def minimal_pdf(text: str, truncate: bool = False) -> bytes:
    """A tiny Skia-shaped PDF: one page, a Type0 font drawn with a hex Tj string decoded through a ToUnicode CMap."""
    import zlib
    nl = '\n'
    codes = ''.join(format(i + 1, '04X') for i in range(len(text)))
    pairs = ''.join('<%04X> <%04X>%s' % (i + 1, ord(ch), nl) for i, ch in enumerate(text))
    cmap = f'begincmap{nl}{len(text)} beginbfchar{nl}{pairs}endbfchar{nl}endcmap'
    content = zlib.compress(f'BT /F1 12 Tf <{codes}> Tj ET'.encode())
    tu = zlib.compress(cmap.encode())

    def stream(data: bytes) -> bytes:
        return b'<< /Filter /FlateDecode /Length ' + str(len(data)).encode() + b' >>\nstream\n' + data + b'\nendstream'

    objs = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        stream(content),
        b'<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>',
        stream(tu),
    ]
    out = b'%PDF-1.4\n' + b''.join(str(i + 1).encode() + b' 0 obj\n' + o + b'\nendobj\n' for i, o in enumerate(objs))
    return out if truncate else out + b'trailer << /Root 1 0 R >>\n%%EOF\n'



def pdfkit_shaped_pdf(text: str) -> bytes:
    """A tiny pdfkit-shaped PDF (the native renderer's writer): /Resources and /Font are INDIRECT objects, text is a TJ
    array of lower-case hex glyph ids with kerning, decoded through a ToUnicode bfrange with an array destination."""
    import zlib
    n = len(text)
    dst = ' '.join('<%04x>' % ord(ch) for ch in text)
    cmap = (f'begincmap\n1 begincodespacerange\n<0000><ffff>\nendcodespacerange\n1 beginbfrange\n'
            f'<0001> <{n:04x}> [{dst}]\nendbfrange\nendcmap')
    tj = ' -26.666667 '.join('<%04x>' % (i + 1) for i in range(n))
    content = zlib.compress(f'BT 1 0 0 1 0 595 Tm /F2 11.25 Tf [{tj}] TJ ET'.encode())
    tu = zlib.compress(cmap.encode())

    def stream(data: bytes) -> bytes:
        return b'<< /Filter /FlateDecode /Length ' + str(len(data)).encode() + b' >>\nstream\n' + data + b'\nendstream'

    objs = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 5 0 R /UserUnit 1 >>',
        stream(content),
        b'<< /ProcSet [/PDF /Text /ImageB /ImageC /ImageI] /Font 6 0 R >>',
        b'<< /F2 7 0 R >>',
        b'<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 8 0 R >>',
        stream(tu),
    ]
    out = b'%PDF-1.3\n' + b''.join(str(i + 1).encode() + b' 0 obj\n' + o + b'\nendobj\n' for i, o in enumerate(objs))
    return out + b'trailer << /Root 1 0 R >>\n%%EOF\n'


class Pdf(unittest.TestCase):
    def test_native_renderer_shape(self):
        # P5: the gate's oracle must read the native renderer's output (indirect /Resources and /Font, TJ arrays).
        info = g.inspect_pdf(pdfkit_shaped_pdf('<img src="http://example.invalid/x.png">'))
        self.assertEqual(info['pages'], 1)
        self.assertEqual(info['text'], '<img src="http://example.invalid/x.png">')

    def test_text_and_pages(self):
        info = g.inspect_pdf(minimal_pdf('H5 <script>'))
        self.assertEqual(info['pages'], 1)
        self.assertEqual(info['text'], 'H5 <script>')

    def test_not_a_pdf_or_truncated(self):
        with self.assertRaises(ValueError):
            g.inspect_pdf(b'<html>not a pdf</html>')
        with self.assertRaises(ValueError):
            g.inspect_pdf(minimal_pdf('x', truncate=True))

    def test_encrypted_pdf_is_refused(self):
        with self.assertRaises(ValueError):
            g.inspect_pdf(b'%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer << /Encrypt 2 0 R >>\n%%EOF\n')


# The same synthetic two-page document from both renderers, shared with rab-worker's PDF oracle tests (provenance in
# packages/rab-worker/src/__tests__/helpers/pdf-inspect.spec.ts). Chromium: inline page /Resources. @react-pdf/renderer
# 4.9.0: INDIRECT /Resources, one BT..ET per glyph run, a WinAnsi standard-14 font, the QR as RGB pixels + /SMask.
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..', 'rab-worker', 'src', '__tests__',
                        'fixtures', 'pdf')
FIXTURE_NEEDLES = ['SYNTHETIC FIXTURE REPORT', 'The <Hostile> & "Quoted" Venue', 'Reference FIXTURE-0001', 'Alex Example',
                   '5h 28m', '£1,234.56', '<script>alert(1)</script>', '<img src="http://example.invalid/x.png">',
                   'Zoë Ł. O’Brien-Ñúñez', 'Fixture Workspace · FIXTURE-0001', 'Page 1 of 2',
                   'Second page: totals 13h 33m · £1,335.55 – end', 'Page 2 of 2']


def fixture(name: str) -> bytes:
    with open(os.path.join(FIXTURES, name), 'rb') as f:
        return f.read()


class PdfRenderers(unittest.TestCase):
    def check(self, pdf: bytes):
        info = g.inspect_pdf(pdf)
        self.assertEqual(info['pages'], 2)
        self.assertEqual(len(info['page_texts']), 2)
        for n in FIXTURE_NEEDLES:
            self.assertIn(n, info['text'])
        self.assertNotIn('�', info['text'])
        self.assertIn('Alex Example', info['page_texts'][0])
        self.assertNotIn('Alex Example', info['page_texts'][1])
        self.assertIn('5h 28m', info['page_texts'][0].split('\n'))  # one line, not "5" + "h 28m"
        self.assertNotIn('Alex ExampleS-001', info['text'])  # separate cells are never glued together
        self.assertEqual(info['images'], 2)  # the JPEG and the QR; a soft mask is not an image of its own
        return info

    def test_chromium_skia(self):
        pdf = fixture('chromium-skia.pdf')
        self.assertTrue(re.search(r'/Type\s*/Page\s*/Resources\s*<<', pdf.decode('latin1')))  # inline resources
        self.check(pdf)

    def test_react_pdf(self):
        pdf = fixture('react-pdf-4.9.0.pdf')
        raw = pdf.decode('latin1')
        self.assertTrue(re.search(r'/Resources\s+\d+\s+0\s+R', raw))  # indirect resources
        self.assertTrue(re.search(r'/SMask\s+\d+\s+0\s+R', raw))
        info = self.check(pdf)
        self.assertIn('Standard font: Café £5 – naïve “quotes”', info['page_texts'][1].split('\n'))

    def test_both_renderers_print_the_same_needles_and_the_gate_needles_shape(self):
        c, r = g.inspect_pdf(fixture('chromium-skia.pdf')), g.inspect_pdf(fixture('react-pdf-4.9.0.pdf'))
        self.assertEqual([n in c['text'] for n in FIXTURE_NEEDLES], [n in r['text'] for n in FIXTURE_NEEDLES])
        self.assertEqual((c['pages'], c['images']), (r['pages'], r['images']))

    def test_object_stream_inherited_resources_literal_strings_and_forms(self):
        import zlib

        def stream(d: str, data: bytes) -> bytes:
            z = zlib.compress(data)
            return f'<< {d} /Filter /FlateDecode /Length {len(z)} >>\nstream\n'.encode() + z + b'\nendstream'

        members = [(1, '<< /Type /Catalog /Pages 2 0 R >>'),
                   (2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources 4 0 R >>'),
                   (3, '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>'),
                   (5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')]
        head, body = '', ''
        for i, t in members:
            head += f'{i} {len(body)} '
            body += t + '\n'
        content = b"BT /F1 12 Tf 72 700 Td (Hello \\(world\\) caf\\351) Tj 14 TL (Next line) ' ET /X1 Do"
        objs = [(4, b'<< /Font << /F1 5 0 R >> /XObject << /X1 7 0 R >> >>'),
                (6, stream('', content)),
                (7, stream('/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Matrix [1 0 0 1 72 600]',
                           b'BT /F1 10 Tf (Inside a form) Tj ET')),
                (8, stream(f'/Type /ObjStm /N {len(members)} /First {len(head)}', (head + body).encode()))]
        pdf = b'%PDF-1.5\n' + b''.join(f'{i} 0 obj\n'.encode() + o + b'\nendobj\n' for i, o in objs) + \
            b'trailer << /Root 1 0 R >>\n%%EOF\n'
        info = g.inspect_pdf(pdf)
        self.assertEqual(info['pages'], 1)
        self.assertEqual(info['page_texts'], ['Hello (world) café\nNext line\nInside a form'])


if __name__ == '__main__':
    unittest.main()


class CredentialMountDir(unittest.TestCase):
    """H250: db-setup's crewflow-db-target hand-over volume is mounted at /run/crewflow/db-target. The mount point must
    exist in the image owned by 1000 without group/other write (writable_dirs), and be EMPTY (a baked-in file would seed
    a fresh volume with a planted database address)."""

    def test_policy_names_the_hand_over_mount_point_empty_and_owned_by_1000(self):
        rp = g.role_policy('image')
        self.assertEqual(rp['credential_mount_dirs'], ['/run/crewflow/db-target'])
        self.assertEqual(rp['writable_dirs'].get('/run/crewflow/db-target'), 1000)
        # The other runtime data directories are unchanged.
        for d in ('/app/storage', '/tmp/crewflow-jobs', '/run/crewflow-health/jobs'):
            self.assertEqual(rp['writable_dirs'].get(d), 1000, d)

    def test_a_file_under_the_mount_point_fails_and_the_empty_directory_passes(self):
        dirs = ['/run/crewflow/db-target']
        self.assertEqual(g.credential_dir_problems({'/run/crewflow/db-target': None, '/run/crewflow': None}, dirs), [])
        problems = g.credential_dir_problems({'/run/crewflow/db-target': None, '/run/crewflow/db-target/target.json': None,
                                              '/run/crewflow/db-target-other/x': None}, dirs)
        self.assertEqual(len(problems), 1)
        self.assertIn('/run/crewflow/db-target/target.json', problems[0])
        self.assertIn('volume mount point /run/crewflow/db-target', problems[0])


class NativeAddonsSmoke(unittest.TestCase):
    """container: the native-addon smoke (argon2id hash+verify, msgpackr native acceleration) runs in the image as
    1000:1000, offline, read-only, and fails closed on a non-zero exit or a missing OK line."""

    def run_container(self, smoke):
        calls = []

        def fake_docker(*args, check=True, timeout=None):
            calls.append(args)
            if '/gate/security-floors.sh' in args:
                out = 'security-floor: OK\n' * 4
                return mock.Mock(returncode=0, stdout=out, stderr='')
            if '/gate/module-paths-gate.cjs' in args:
                return mock.Mock(returncode=0, stdout='module-paths-gate: OK\n', stderr='')
            if '/gate/native-addons-smoke.cjs' in args:
                return mock.Mock(returncode=smoke[0], stdout=smoke[1], stderr='')
            raise AssertionError(f'unexpected docker call {args}')

        c = g.Check('image-container', 'release', None)
        with mock.patch.object(g, 'docker', fake_docker):
            g.cmd_container(mock.Mock(role='image', image='img@sha256:' + '0' * 64), c)
        smoke_calls = [a for a in calls if '/gate/native-addons-smoke.cjs' in a]
        self.assertEqual(len(smoke_calls), 1, calls)
        return c, smoke_calls[0]

    def test_ok_passes_and_runs_as_runtime_user_offline_read_only(self):
        c, args = self.run_container((0, 'native-addons-smoke: OK argon2id m=19456,t=2,p=1 hash+verify; msgpackr native\n'))
        self.assertEqual(c.fails, [])
        self.assertEqual(c.status, 'PASS')
        a = list(args)
        self.assertEqual(a[a.index('--network') + 1], 'none')
        self.assertEqual(a[a.index('--user') + 1], '1000:1000')
        self.assertIn('--read-only', a)
        self.assertIn('--cap-drop', a)
        self.assertTrue(any(x.startswith('type=bind,source=') and x.endswith('target=/gate/native-addons-smoke.cjs,readonly') for x in a))
        self.assertTrue(os.path.isfile(g.NATIVE_SMOKE))

    def test_nonzero_exit_fails(self):
        c, _ = self.run_container((1, 'native-addons-smoke: FAIL: msgpackr native acceleration is not enabled\n'))
        self.assertEqual(c.status, 'FAIL')
        self.assertTrue(any('native-addons-smoke' in f for f in c.fails), c.fails)

    def test_exit_zero_without_ok_line_fails(self):
        c, _ = self.run_container((0, '\n'))
        self.assertEqual(c.status, 'FAIL')
