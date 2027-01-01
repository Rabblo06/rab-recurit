import { v7 as uuidv7 } from 'uuid';

/**
 * D-5 (owner, 2027-01-01): the id of a NEW sidebar item (shortcut or folder) is `s` + a UUID v7 from the uuid package,
 * time-ordered, as Twenty makes its navigation-menu-item ids in the app. Items already saved keep their ids (older ones are
 * `s` + a v4 UUID); nothing reads time out of an id. 37 characters, inside the server's item-id rule
 * (`/^[A-Za-z0-9_-]{1,40}$/`, rab-server navigation-layout.validation.ts). The id is a key inside the caller's own sidebar
 * layout (browser storage namespaced by user and workspace), never a secret, and only ever shown back to that same user
 * (THREAT-MODEL.md, UUID v7 app-made ids).
 */
export const newNavItemId = (): string => `s${uuidv7()}`;
