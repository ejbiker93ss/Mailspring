// A loopback stand-in for the SmarterMail API used by the native regression tests.
// Like the real server, it assigns a new UID on every move without reporting it,
// and leaves Message-IDs out of folder listings. Tests steer it through /control.
const http = require('http');

function createSmarterMailMock() {
  const folders = new Map();
  const sent = [], requests = [], faults = [];
  let nextUid = 1000, token = 1;

  const listing = ({ mid, ...row }) => row;
  const folder = (name) => folders.get(name) || folders.set(name, []).get(name);
  const take = (name, uids) => {
    const wanted = new Set(uids.map(Number));
    const rows = folder(name);
    folders.set(name, rows.filter((row) => !wanted.has(row.uid)));
    return rows.filter((row) => wanted.has(row.uid));
  };
  const move = (from, uids, to) =>
    folder(to).push(...take(from, uids).map((row) => ({ ...row, uid: nextUid++ })));

  const control = {
    seed({ folder: name, count, first = 1, subject = 'Message' }) {
      folder(name);
      for (let i = 0; i < count; ++i) {
        const uid = first + i;
        folder(name).push({
          uid,
          subject: `${subject} ${uid}`,
          internalDate: new Date(1700000000000 + uid * 60000).toISOString(),
          from: `sender${uid}@example.invalid`,
          to: 'me@example.invalid',
          isSeen: false,
          mid: `<${name}.${uid}@example.invalid>`.replace(/ /g, ''),
        });
      }
    },
    remove: ({ folder: name, uids }) => void take(name, uids),
    // Applies `status` (or `body` with HTTP 200) to the next `times` matching requests.
    fault: (fault) => void faults.push(fault),
    clearFaults: () => void faults.splice(0),
    expireToken: () => void ++token,
    state: () => ({ folders: Object.fromEntries(folders), sent, requests: requests.splice(0) }),
  };

  const api = {
    'auth/authenticate-user': () => ({ success: true, accessToken: `token-${token}` }),
    'folders/list-email-folders': () => ({
      success: true,
      folderList: [...folders].map(([path, rows]) => ({ path, name: path, totalMessages: rows.length })),
    }),
    'mail/messages': ({ folder: name, skip, take: size, search }) => {
      const rows = folder(name)
        .filter((row) => !search || row.subject.includes(search))
        .sort((a, b) => b.internalDate.localeCompare(a.internalDate));
      return { success: true, totalCount: rows.length, results: rows.slice(skip, skip + size).map(listing) };
    },
    'mail/message': ({ folder: name, uid }) => {
      const row = folder(name).find((x) => x.uid === Number(uid));
      if (!row) return null;
      const header = `Message-ID: ${row.mid}\r\nSubject: ${row.subject}\r\n`;
      return { success: true, messageData: { ...listing(row), header, messagePlainText: `Body of ${row.subject}` } };
    },
    'mail/move-messages': (body) => {
      move(body.folder, body.UID, body.destinationFolder);
      return { success: true };
    },
    'mail/delete-messages': (body) => {
      if (body.moveToDeleted) move(body.folder, body.UID, 'Deleted Items');
      else take(body.folder, body.UID);
      return { success: true };
    },
    'mail/messages-patch': () => ({ success: true }),
    'mail/messages-flag-patch': () => ({ success: true }),
    'mail/message-put': (body) => {
      sent.push(body);
      return { success: true };
    },
  };

  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body = text && text[0] === '{' ? JSON.parse(text) : {};
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === '/control') return reply(200, control[body.op](body) || {});

    const path = req.url.replace('/api/v1/', '');
    requests.push({ path, body });
    const fault = faults.find(
      (x) => x.times > 0 && x.path === path && (!x.folder || x.folder === body.folder)
    );
    if (fault) {
      --fault.times;
      return reply(fault.status || 200, fault.body || {});
    }
    if (!path.startsWith('auth/') && req.headers.authorization !== `Bearer token-${token}`) return reply(401, {});
    const result = api[path] && api[path](body);
    return result ? reply(200, result) : reply(api[path] ? 400 : 404, {});
  });
}

module.exports = { createSmarterMailMock };
