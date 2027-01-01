import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { v4 as uuidv4 } from 'uuid';

import { newNavItemId } from './nav-item-id';
import { parseShortcuts } from './nav-shortcuts';

// D-5: new sidebar item ids are `s` + UUID v7; items saved before keep their `s` + v4 ids. Test-only version pattern.
const NEW_ID = /^s[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SERVER_ITEM_ID_RULE = /^[A-Za-z0-9_-]{1,40}$/; // rab-server navigation-layout.validation.ts ID_RE

describe('D-5: sidebar item ids', () => {
  it('a new id is s + a version-7, RFC-variant UUID, unique, and inside the server item-id rule', () => {
    const made = Array.from({ length: 2_000 }, () => newNavItemId());
    for (const id of made) {
      expect(id).toMatch(NEW_ID);
      expect(id).toMatch(SERVER_ITEM_ID_RULE);
    }
    expect(new Set(made).size).toBe(made.length);
  });

  it('a layout saved before D-5 (v4-based ids) still loads unchanged, and new v7 items sit beside and inside it', () => {
    const folder = `s${uuidv4()}`;
    const oldItem = `s${uuidv4()}`;
    const newItem = newNavItemId();
    const parsed = parseShortcuts(JSON.stringify([
      { id: folder, kind: 'folder', label: 'Team', icon: 'folder' },
      { id: oldItem, kind: 'object', label: 'Shifts', icon: 'shift', target: 'shifts', parentId: folder },
      { id: newItem, kind: 'object', label: 'Users', icon: 'object', target: 'users', parentId: folder },
    ]));
    expect(parsed.map((s) => [s.id, s.parentId])).toEqual([[folder, null], [oldItem, folder], [newItem, folder]]);
  });

  it('the sidebar makes item ids only through newNavItemId (no inline randomUUID left)', () => {
    const src = readFileSync(join(__dirname, 'SidebarNavigation.tsx'), 'utf8');
    expect(src).not.toMatch(/randomUUID/);
    expect(src.match(/id: newNavItemId\(\)/g)).toHaveLength(3);
  });
});
