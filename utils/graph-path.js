/**
 * Putting an ID into a Graph resource path.
 */

/**
 * An ID as exactly one segment of a resource path. Use it wherever a value
 * from a caller or from Graph goes into a path:
 *
 *   callGraphAPI(token, 'GET', `me/messages/${idSegment(id)}/attachments`)
 *
 * Only `/`, which would start another segment, and `%`, which marks an escape,
 * are escaped here. The Graph client encodes the rest and keeps these escapes,
 * so nothing is encoded twice; an ID without either comes back unchanged.
 * Don't use it for a folder path such as `Parent/Child`: `folder/resolve.js`
 * turns that into an ID first.
 *
 * A `$batch` URL is sent as written, so there the whole ID has to be encoded:
 * use `encodeURIComponent(id)`.
 * @param {string} id
 * @returns {string}
 */
function idSegment(id) {
  return String(id).replace(/[%/]/g, encodeURIComponent);
}

module.exports = { idSegment };
