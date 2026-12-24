/**
 * Whether a metadata read may go straight to Microsoft Graph.
 *
 * The installed phone app has no job server and no local mirror, but its
 * WebView origin (`https://archive.local`) is a secure context, so MSAL and
 * direct Graph reads work there. A browser on a LAN address has neither a job
 * server nor WebCrypto, and must report that the archive server is
 * unreachable instead of failing as a mysterious sign-in error.
 */
export function canReadGraphDirect(isLocalMachine: boolean, hasJobServer: boolean): boolean {
  return isLocalMachine || !hasJobServer;
}
