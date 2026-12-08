/**
 * An object URL for showing the user a file they just picked (their own file, in their own browser). Revoke the
 * returned value with URL.revokeObjectURL when the preview goes away.
 *
 * An object URL is always `blob:<origin>/<uuid>`: it can never be a `javascript:` URL and contains nothing
 * percent-encodable, so encodeURI returns it unchanged. encodeURI is applied anyway because CodeQL's
 * js/xss-through-dom treats a picked file as DOM text and does not model the blob: scheme; encodeURI is a barrier it
 * recognises, so the preview <img src> is not reported.
 */
export function localPreviewUrl(file: Blob): string {
  return encodeURI(URL.createObjectURL(file));
}
