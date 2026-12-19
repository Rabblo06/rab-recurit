/**
 * BUG-001 (P1) startup check for rab-api, fail closed (owner decision 2026-12-19, option c). In production the web app
 * reaches the API ONLY on its own address: each workspace host's Cloudflare edge Worker (packages/rab-edge) forwards
 * `/rest/v1/*` to this API with the shared proxy secret. Production rab-api therefore refuses to start when
 *   - CREWFLOW_EDGE_PROXY_SECRET is missing (the Worker could not prove itself, so workspace routing and the client
 *     address would be unusable), or
 *   - VITE_API_URL is present in this API's environment and is not the relative `/rest/v1` (a web app pointed at the API
 *     on another site: sign-in succeeds, then third-party-cookie blocking signs the user straight back out).
 * The web app's own build refuses any other VITE_API_URL too (rab-front/vite.config.ts): this process cannot see it.
 * Called from main.ts only, because the Worker process (which shares env.validation.ts) never receives web traffic.
 * Names only, never a value.
 */
export const ONE_ADDRESS_API_PATH = '/rest/v1';

export interface OneAddressInputs {
  isProduction: boolean;
  edgeProxySecret: string | undefined;
  /** The raw VITE_API_URL of this process's environment, if any (blank = unset). */
  viteApiUrl: string | undefined;
}

export function oneAddressProductionProblems(inputs: OneAddressInputs): string[] {
  if (!inputs.isProduction) return [];
  const problems: string[] = [];
  if (!inputs.edgeProxySecret) {
    problems.push(
      'CREWFLOW_EDGE_PROXY_SECRET is not set. In production the web app and the API share one address: the edge Worker (packages/rab-edge) forwards /rest/v1 from every workspace host with this shared secret. Set the same value here and as the Worker secret PROXY_SECRET (openssl rand -hex 32).',
    );
  }
  const viteApiUrl = inputs.viteApiUrl?.trim();
  if (viteApiUrl && viteApiUrl !== ONE_ADDRESS_API_PATH) {
    problems.push(
      `VITE_API_URL must be the relative ${ONE_ADDRESS_API_PATH} in production: the web app calls the API on its own address (one address for web and API), never a URL on another site, where browsers that block third-party cookies sign users straight back out.`,
    );
  }
  return problems;
}

/** Throws the boot refusal when there is any problem (the same wording style as env.validation.ts). */
export function assertOneAddressProduction(inputs: OneAddressInputs): void {
  const problems = oneAddressProductionProblems(inputs);
  if (problems.length > 0) throw new Error(`Invalid environment configuration for production:\n${problems.join('\n')}`);
}
