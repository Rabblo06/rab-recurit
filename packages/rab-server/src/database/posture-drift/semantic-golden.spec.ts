import { SUPPORTED_FINGERPRINT_MAJORS } from '../typeorm/workspace-schema/v1/expected-fingerprints';
import { SEMANTIC_GOLDEN_BY_MAJOR } from './semantic-golden';
import { splitSemanticGolden } from './semantic-posture';

/**
 * DB-SETUP §6 (PostgreSQL 17): a major is accepted only when BOTH reviewed artefacts exist for it — the workspace
 * fingerprints (expected-fingerprints*.ts, the migrator refuses otherwise) and the semantic posture golden (production
 * refuses an unmapped major at boot). This keeps the two lists from drifting apart when a major is added or removed.
 */
describe('semantic posture goldens per PostgreSQL major', () => {
  it('exactly the fingerprint-supported majors have a semantic golden', () => {
    expect(Object.keys(SEMANTIC_GOLDEN_BY_MAJOR).map(Number).sort()).toEqual([...SUPPORTED_FINGERPRINT_MAJORS].sort());
  });

  it('every golden is a non-empty, sorted, duplicate-free core posture (no workspace template, no test marker)', () => {
    for (const major of SUPPORTED_FINGERPRINT_MAJORS) {
      const golden = SEMANTIC_GOLDEN_BY_MAJOR[major]!;
      const { core, workspace } = splitSemanticGolden(golden);
      expect(core.length).toBeGreaterThan(500);
      expect(workspace).toEqual([]);
      expect(new Set(golden).size).toBe(golden.length);
      expect(golden.filter((l) => l.includes('disposable_test_database'))).toEqual([]);
    }
  });

  it('majors differ only where the server differs: the MAINTAIN privilege (17+), the baked fingerprint literal and the uuid_v7 body (18+)', () => {
    const pg16 = new Set(SEMANTIC_GOLDEN_BY_MAJOR[16]);
    for (const major of [17, 18]) {
      const other = new Set(SEMANTIC_GOLDEN_BY_MAJOR[major]);
      const added = [...other].filter((l) => !pg16.has(l));
      const removed = [...pg16].filter((l) => !other.has(l));
      const isProvision = (l: string) => l.startsWith('function|provision_workspace(p_workspace_id uuid)|');
      // D-4 (SQL-REVIEW §103): core.uuid_v7() is the native pg_catalog.uuidv7() wrapper on 18 and the portable body on 16/17;
      // everything else on its line (owner, invoker, language, volatility, pinned search_path) is the same on every major.
      const isUuidV7 = (l: string) => l.startsWith('function|uuid_v7()|owner=rab_secure_owner|definer=false|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=');
      const bodyDiffers = major >= 18 ? 1 : 0;
      expect(added.filter((l) => !isProvision(l) && !isUuidV7(l))).toEqual(['acl|audit_log|crewflow:MAINTAIN:false']);
      expect(added.filter(isProvision)).toHaveLength(1);
      expect(added.filter(isUuidV7)).toHaveLength(bodyDiffers);
      expect(removed).toHaveLength(1 + bodyDiffers);
      expect(removed.every((l) => isProvision(l) || isUuidV7(l))).toBe(true);
    }
  });
});
