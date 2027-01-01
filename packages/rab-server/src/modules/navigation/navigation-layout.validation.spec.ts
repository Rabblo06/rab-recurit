import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

import { NavigationLayoutInvalid, validateNavigationItems } from './navigation-layout.validation';

/**
 * D-5 (owner, 2027-01-01): the web console now makes new sidebar item ids as `s` + UUID v7 (rab-front shell/nav-item-id.ts),
 * where earlier items were `s` + UUID v4. Both must pass the server's item-id rule, a layout saved before D-5 must still
 * load and save unchanged, and record references to v7 row ids are accepted like v4 ones.
 */
describe('D-5: sidebar navigation item ids (v4 saved before, v7 from now on)', () => {
  const v4Folder = `s${uuidv4()}`;
  const v4Item = `s${uuidv4()}`;
  const v7Item = `s${uuidv7()}`;

  it('the new id format fits the item-id rule (37 characters, at most 40)', () => {
    expect(v7Item).toHaveLength(37);
    expect(validateNavigationItems([{ id: v7Item, kind: 'object', label: 'Users', icon: 'object', target: 'users' }])).toHaveLength(1);
  });

  it('a layout saved before D-5 (v4-based ids) validates unchanged, ids and parent links kept', () => {
    const saved = [
      { id: v4Folder, kind: 'folder', label: 'Team', icon: 'folder', target: null, parentId: null },
      { id: v4Item, kind: 'object', label: 'Shifts', icon: 'shift', target: 'shifts', parentId: v4Folder },
    ];
    expect(validateNavigationItems(saved)).toEqual([
      { id: v4Folder, kind: 'folder', label: 'Team', icon: 'folder', target: null, parentId: null },
      { id: v4Item, kind: 'object', label: 'Shifts', icon: 'shift', target: 'shifts', parentId: v4Folder },
    ]);
  });

  it('old and new ids mix in one layout; a v7 item may sit in a v4 folder; a record reference may be a v7 row id', () => {
    const rowId = uuidv7();
    const out = validateNavigationItems([
      { id: v4Folder, kind: 'folder', label: 'Team', icon: 'folder' },
      { id: v7Item, kind: 'record', label: 'Alex', icon: 'person', target: `Staff:${rowId}`, parentId: v4Folder },
      { id: v4Item, kind: 'object', label: 'Users', icon: 'object', target: 'users' },
    ]);
    expect(out.map((i) => [i.id, i.parentId])).toEqual([[v4Folder, null], [v7Item, v4Folder], [v4Item, null]]);
    expect(out[1]!.target).toBe(`Staff:${rowId}`);
  });

  it('still refuses an id outside the rule (fail closed is unchanged)', () => {
    expect(() => validateNavigationItems([{ id: `s${uuidv7()}${'x'.repeat(4)}`, kind: 'object', label: 'Users', icon: 'object', target: 'users' }])).toThrow(NavigationLayoutInvalid);
    expect(() => validateNavigationItems([{ id: 's<script>', kind: 'object', label: 'Users', icon: 'object', target: 'users' }])).toThrow(NavigationLayoutInvalid);
  });
});
