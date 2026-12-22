/**
 * Putting an ID into a Graph resource path.
 */

/**
 * An ID, ready to go into a resource path. Use it wherever a value from a
 * caller or from Graph goes into a path:
 *
 *   callGraphAPI(token, 'GET', `me/messages/${idSegment(id)}/attachments`)
 *
 * It only marks a `/` in the ID as `%2F`, which tells it apart from the
 * separators around it. That doesn't make the ID safe to send: Graph reads
 * `%2F` as a separator too, so the Graph client refuses the path. An ID
 * without a slash comes back unchanged, and the client encodes it once.
 * Don't use it for a folder path such as `Parent/Child`: `folder/resolve.js`
 * turns that into an ID first.
 *
 * A `$batch` URL is sent as written, so there the whole ID has to be encoded:
 * use `encodeURIComponent(id)`.
 * @param {string} id
 * @returns {string}
 */
function idSegment(id) {
  return String(id).replace(/\//g, '%2F');
}

module.exports = { idSegment };
