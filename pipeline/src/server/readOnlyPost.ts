/**
 * The POSTs that are reads wearing a POST.
 *
 * Two endpoints take a list of ids, which is why they are not GETs: `/thumb/sizes`
 * asks how many bytes of each rendition are already on disk, and `/thumb/warm`
 * starts filling the cache ahead of a scroll. Neither changes a setting, starts
 * a job or touches the archive's contents, and both are things a remote reader
 * legitimately needs: without them a guest's scroll is cold and the PDF export
 * cannot tell whether its re-encode is smaller.
 *
 * Kept as a named list in its own module rather than an exception buried in the
 * dispatcher, so the next route that wants this has one place to look and the
 * rule stays testable without starting a server.
 */
const READ_ONLY_POSTS = new Set(["/thumb/sizes", "/thumb/warm"]);

export function isReadOnlyPost(method: string | undefined, path: string): boolean {
  return method === "POST" && READ_ONLY_POSTS.has(path);
}
