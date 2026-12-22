import type { EnvironmentContext, JestEnvironmentConfig } from '@jest/environment';
import JSDOMEnvironment from '@jest/environment-jsdom-abstract';
import * as jsdom from 'jsdom';

/**
 * rab-front's Jest DOM environment: Jest's own jsdom environment class (`@jest/environment-jsdom-abstract`, the
 * documented bring-your-own-jsdom route) driven by the jsdom this package installs. `jest-environment-jsdom` pins an
 * older jsdom (29.x: jsdom 20; 30.x: jsdom 26), whose parse5 7 carries GHSA-wp8c-jm64-5g84; jsdom >= 31 depends on the
 * fixed parse5 >= 8.1.1. Test-side only, never product code.
 *
 * Kept equal to the jsdom 20 environment the suite was written against:
 *   - No canvas backend. jsdom >= 31 draws <canvas> through `@napi-rs/canvas` whenever that package resolves, and here it
 *     resolves only by accident (hoisted from pdfjs-dist). jsdom 20 had no backend (it looked for `canvas`, which is not
 *     installed), so `getContext()` returned null and the canvas components (BackgroundPaths, WelcomeHalftoneCanvas)
 *     took their no-canvas path. Same answer here: null, which is what jsdom itself returns without a backend.
 *   - `window.location` stays configurable (the jsdom patch in .yarn/patches), so specs can still stand in for
 *     navigation (`location.replace` / `reload`) the way they did on jsdom 20.
 */
export default class RabFrontJsdomEnvironment extends JSDOMEnvironment {
  constructor(config: JestEnvironmentConfig, context: EnvironmentContext) {
    super(config, context, jsdom);
    this.global.HTMLCanvasElement.prototype.getContext = function getContext() {
      return null;
    };
  }
}
