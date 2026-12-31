// Away, the front door gives every link to Wings the visitor's own address (nginx runs this, see front.conf).
//
// The panel writes a link with the address its node was saved with, which an owner may have changed
// and an install keeps when the server's own changes. So a link is known by Wings' port and what the
// panel puts around it, whatever its host. Any other address in a page is the owner's own text and
// stays. An https address stays too: an https page may open it, and Wings may answer it there itself.
const chunks = [];

// The links a panel writes, with plain or JSON-escaped slashes: the console, uploads and downloads, and
// the check behind Pelican's node health icon (node-client-connectivity.blade.php).
const links = (r, text) => {
  const address = "(://)[\\w.-]+:" + r.variables.wings_address.split(":")[1];
  return [
    "(ws)" + address + "(?=/api/servers/[0-9a-f-]+/ws[\"'&\\\\])",
    "(http)" + address + "(?=/(?:upload/file|download/file|download/backup)\\?token=)",
    "(?<=fetch\\(')(http)" + address + "(?=', \\{ mode: 'no-cors')",
  ].reduce(
    (page, link) => page.replace(new RegExp(link.replace(/\//g, "\\\\?/"), "g"), (_, scheme, slashes) => scheme + "s" + slashes + r.variables.away),
    text,
  );
};

const changes = (r) => r.variables.away && /^(text\/html|application\/json)/.test(r.headersOut["Content-Type"]);

function head(r) {
  if (changes(r)) delete r.headersOut["Content-Length"];
}

function page(r, data, flags) {
  if (!changes(r)) {
    r.sendBuffer(data, flags);
    r.done();
    return;
  }
  chunks.push(data);
  if (flags.last) r.sendBuffer(links(r, Buffer.concat(chunks.splice(0)).toString()), flags);
}

// A download is a redirect to Wings.
function location(r) {
  const to = r.variables.upstream_http_location || "";
  return r.variables.away ? links(r, to) : to;
}

export default { head, page, location };
