/** Sanitized, finite certificate failure categories. Never log a certificate,
 * peer address, provider URL, OpenSSL message or arbitrary error code. */
export type TlsFailure =
  'tls-untrusted' | 'tls-expired' | 'tls-identity' | 'tls-invalid';

export function tlsFailure(error: unknown): TlsFailure | undefined {
  // Undici may preserve the socket error directly or wrap it as a cause.
  // Limit traversal; an arbitrary error object is not a diagnostic document.
  const seen = new Set<object>();
  for (let depth = 0; depth < 4; depth++) {
    if (!(error instanceof Error) || seen.has(error)) return;
    seen.add(error);
    switch ((error as NodeJS.ErrnoException).code) {
      case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      case 'SELF_SIGNED_CERT_IN_CHAIN':
      case 'UNABLE_TO_GET_ISSUER_CERT':
      case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      case 'CERT_UNTRUSTED':
        return 'tls-untrusted';
      case 'CERT_HAS_EXPIRED':
      case 'CERT_NOT_YET_VALID':
        return 'tls-expired';
      case 'ERR_TLS_CERT_ALTNAME_INVALID':
        return 'tls-identity';
      case 'CERT_REVOKED':
      case 'INVALID_CA':
      case 'CERT_SIGNATURE_FAILURE':
      case 'INVALID_PURPOSE':
      case 'PATH_LENGTH_EXCEEDED':
        return 'tls-invalid';
    }
    error = error.cause;
  }
}
