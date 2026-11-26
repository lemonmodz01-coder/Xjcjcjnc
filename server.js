// LemonModz FS20 - servidor de salas + relay (substitui o servidor antigo
// que foi desativado). Sem dependencias externas (so' Node.js puro), pensado
// pra rodar gratis num host tipo Render Web Service (free tier).
//
// Protocolo do lado do jogo (lido em scripts/network/BHDroidFS20Transport.lua):
//   GET /bridge?action=<kind>&rid=<n>&proto=BHFS20_V35_ACCESS&dev=<installId>&akey=<key>&...
//   O jogo trata a resposta como um feed de "notificacoes" (RSS). Cada item
//   vira um registro com: title, message(=description), url(=link),
//   image(=enclosure), date(=pubDate). O cliente procura por
//   title == "BHFS20:<rid>:<KIND>" e separa o "message" em campos com "|".
//
// Acoes suportadas (todas vistas no cliente): ping, list, details, register,
// setinfo, heartbeat, offline, remove, sessioncheck, checkkey.
//
// Cada sala "roda" de verdade no celular que hospeda (ENet nativo na porta
// 10823) - este servidor so' faz 2 coisas: (1) matchmaking (lista de salas)
// e (2) um relay cego de bytes em /relay para quem estiver atras de NAT/4G
// conseguir se conectar no celular host sem abrir porta no roteador.

'use strict';
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

// ---------------------------------------------------------------------------
// Estado em memoria (ok para free tier; some se o processo reiniciar, o que
// e' aceitavel pois o cliente re-registra a sala sozinho quando isso acontece)
// ---------------------------------------------------------------------------
const rooms = new Map(); // id(string) -> room
let nextRoomId = 1000;

const ROOM_ONLINE_TTL_MS = 5 * 60 * 1000; // 5 min sem heartbeat/registro -> sala cai
const ACCESS_KEYS = loadAccessKeys(); // null = chave desativada (libera geral)

function loadAccessKeys() {
    // Defina a variavel de ambiente ACCESS_KEYS (separadas por virgula) no
    // painel do host (ex.: Render -> Environment) se quiser exigir uma chave
    // de acesso. Deixe vazio/ausente para liberar o multiplayer pra qualquer
    // um que tenha o endereco do servidor.
    const raw = process.env.ACCESS_KEYS;
    if (!raw || !raw.trim()) return null;
    return new Set(raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean));
}

function now() { return Date.now(); }

function newToken(len) {
    return crypto.randomBytes(len || 16).toString('hex').toUpperCase().slice(0, len || 24);
}

function pipeJoin(fields) {
    return fields.map(f => (f === null || f === undefined) ? '' : String(f)).join('|');
}

function sweepRooms() {
    const cutoff = now() - ROOM_ONLINE_TTL_MS;
    for (const [id, r] of rooms) {
        if (r.lastSeen < cutoff) rooms.delete(id);
    }
}

function checkAccess(dev, akey) {
    if (ACCESS_KEYS === null) return true; // chave desativada -> todo mundo passa
    if (!akey) return false;
    return ACCESS_KEYS.has(String(akey).toUpperCase());
}

// ---------------------------------------------------------------------------
// Monta a resposta no formato de feed RSS que o notification manager nativo
// espera (title/description/link/enclosure/pubDate).
// ---------------------------------------------------------------------------
function xmlEscape(s) {
    return String(s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function rssResponse(items) {
    const itemsXml = items.map(it => (
        '<item>' +
        '<title>' + xmlEscape(it.title) + '</title>' +
        '<description>' + xmlEscape(it.message || '') + '</description>' +
        '<link>' + xmlEscape(it.url || '') + '</link>' +
        (it.image !== undefined ? '<enclosure url="' + xmlEscape(it.image) + '"/>' : '') +
        '<pubDate>' + xmlEscape(it.date || new Date().toUTCString()) + '</pubDate>' +
        '</item>'
    )).join('');
    return '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>' + itemsXml + '</channel></rss>';
}

function sendRss(res, rid, kind, message, url, image, date) {
    const body = rssResponse([{ title: 'BHFS20:' + rid + ':' + kind, message, url, image, date }]);
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
    res.end(body);
}

function sendRssMulti(res, items) {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
    res.end(rssResponse(items));
}

function sendError(res, rid, reason) {
    sendRss(res, rid, 'ERROR', reason, '', '', '');
}

// ---------------------------------------------------------------------------
// /bridge
// ---------------------------------------------------------------------------
function handleBridge(req, res, query) {
    const action = query.get('action') || '';
    const rid = query.get('rid') || '0';
    const dev = query.get('dev') || '';
    const akey = query.get('akey') || '';

    sweepRooms();

    if (!checkAccess(dev, akey)) {
        return sendError(res, rid, 'KEY_INVALID');
    }

    switch (action) {
        case 'ping':
            return sendRss(res, rid, 'PING', 'ok', '', '', '');

        case 'checkkey':
            // Ja' passou por checkAccess acima; se chegou aqui a chave e' valida.
            return sendRss(res, rid, 'OK', 'ok', '', '', '');

        case 'sessioncheck':
            return sendRss(res, rid, 'OK', 'ok', '', '', '');

        case 'register': {
            let id = query.get('id');
            let token = query.get('token');
            const existing = id && rooms.get(String(id));

            if (!existing || !token || existing.token !== token) {
                id = String(nextRoomId++);
                token = newToken(24);
            }

            const room = {
                id,
                token,
                dev,
                name: query.get('name') || 'FS20 Game',
                hasPassword: query.get('hasPassword') === '1',
                password: '', // o jogo nao manda a senha real aqui; ok manter vazio
                capacity: parseInt(query.get('capacity') || '8', 10) || 8,
                players: parseInt(query.get('players') || '1', 10) || 1,
                mapName: query.get('mapName') || 'FS20 Map',
                mapId: query.get('mapId') || query.get('mapName') || 'MapUS',
                mods: query.get('mods') || '',
                // host 'publico' do request HTTP (IP de quem registrou) - usado
                // como endereco pra tentativa de conexao direta (mesma rede/
                // wifi/hotspot). Quando os dois estao em redes diferentes, essa
                // conexao direta tende a falhar e so' resta o relay /relay.
                host: (req.socket.remoteAddress || '').replace('::ffff:', ''),
                port: 10823,
                lastSeen: now()
            };
            rooms.set(id, room);
            return sendRss(res, rid, 'REGISTER', pipeJoin([id, token]), '', '', '');
        }

        case 'heartbeat':
        case 'setinfo': {
            const id = query.get('id');
            const token = query.get('token');
            const room = id && rooms.get(String(id));
            if (!room || room.token !== token) {
                return sendError(res, rid, 'INVALID_ROOM_OR_TOKEN');
            }
            room.lastSeen = now();
            if (action === 'setinfo') {
                if (query.get('name')) room.name = query.get('name');
                if (query.get('capacity')) room.capacity = parseInt(query.get('capacity'), 10) || room.capacity;
            }
            if (query.get('players')) room.players = parseInt(query.get('players'), 10) || room.players;
            return sendRss(res, rid, 'OK', 'ok', '', '', '');
        }

        case 'offline': {
            const id = query.get('id');
            const token = query.get('token');
            const room = id && rooms.get(String(id));
            if (room && room.token === token) room.lastSeen = 0; // vira OFFLINE no proximo list, sweep remove depois
            return sendRss(res, rid, 'OK', 'ok', '', '', '');
        }

        case 'remove': {
            const id = query.get('id');
            const token = query.get('token');
            const room = id && rooms.get(String(id));
            if (!room || room.token !== token) {
                return sendError(res, rid, 'INVALID_ROOM_OR_TOKEN');
            }
            rooms.delete(String(id));
            return sendRss(res, rid, 'OK', 'ok', '', '', '');
        }

        case 'list': {
            const items = [];
            for (const r of rooms.values()) {
                const online = r.lastSeen >= now() - ROOM_ONLINE_TTL_MS && r.lastSeen > 0;
                items.push({
                    title: 'BHFS20:' + rid + ':ROOM',
                    message: pipeJoin([
                        r.id, r.name, 0, r.capacity, r.players, r.mapName,
                        r.hasPassword ? 1 : 0, 1, online ? 1 : 0
                    ])
                });
            }
            return sendRssMulti(res, items);
        }

        case 'details': {
            const id = query.get('id');
            const room = id && rooms.get(String(id));
            if (!room) return sendError(res, rid, 'ROOM_NOT_FOUND');
            return sendRss(
                res, rid, 'DETAIL',
                pipeJoin([room.id, room.name, 0, room.capacity, room.players, room.mapName,
                    room.mapId, room.hasPassword ? 1 : 0, '', room.mods]),
                room.host, String(room.port), ''
            );
        }

        default:
            return sendError(res, rid, 'UNKNOWN_ACTION');
    }
}

// ---------------------------------------------------------------------------
// /relay (WSS) - tunel cego: encaminha bytes brutos entre quem hospeda a sala
// e quem esta entrando, pareados por roomId+token. Sem libs externas: faz o
// handshake WebSocket na mao (RFC 6455).
// ---------------------------------------------------------------------------
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const pendingPairs = new Map(); // key "roomId:token" -> socket esperando o par

function wsAccept(req, socket) {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
}

function wsFrame(buf) {
    const len = buf.length;
    let header;
    if (len < 126) {
        header = Buffer.from([0x82, len]);
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x82; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x82; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, buf]);
}

function wsUnwrap(socket, onMessage) {
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
            if (buf.length < 2) return;
            const masked = (buf[1] & 0x80) !== 0;
            let len = buf[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (buf.length < 4) return;
                len = buf.readUInt16BE(2); offset = 4;
            } else if (len === 127) {
                if (buf.length < 10) return;
                len = Number(buf.readBigUInt64BE(2)); offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (buf.length < offset + maskLen + len) return;
            let payload = buf.slice(offset + maskLen, offset + maskLen + len);
            if (masked) {
                const mask = buf.slice(offset, offset + 4);
                const unmasked = Buffer.alloc(len);
                for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
                payload = unmasked;
            }
            const opcode = buf[0] & 0x0f;
            buf = buf.slice(offset + maskLen + len);
            if (opcode === 0x8) { socket.end(); return; } // close
            if (opcode === 0x1 || opcode === 0x2) onMessage(payload);
            // 0x9 ping / 0xA pong ignorados (TCP ja mantem a conexao viva)
        }
    });
}

function handleRelayUpgrade(req, socket, head) {
    const query = new URL(req.url, 'http://x').searchParams;
    const roomId = query.get('room') || '';
    const token = query.get('token') || '';
    const role = query.get('role') || ''; // "host" ou "guest"
    const pairKey = roomId + ':' + token;

    if (!roomId || !token || !role) {
        socket.destroy();
        return;
    }

    wsAccept(req, socket);

    const waiting = pendingPairs.get(pairKey);
    if (waiting && waiting.role !== role) {
        // Par encontrado: liga os dois lados, encaminhando bytes crus.
        pendingPairs.delete(pairKey);
        const a = socket, b = waiting.socket;
        wsUnwrap(a, data => { try { b.write(wsFrame(data)); } catch (e) {} });
        wsUnwrap(b, data => { try { a.write(wsFrame(data)); } catch (e) {} });
        a.on('close', () => b.destroy());
        b.on('close', () => a.destroy());
        a.on('error', () => b.destroy());
        b.on('error', () => a.destroy());
    } else {
        // Espera o outro lado aparecer (timeout de 40s, igual ao
        // WSS_JOIN_TIMEOUT_MS do cliente).
        pendingPairs.set(pairKey, { role, socket });
        const timer = setTimeout(() => {
            if (pendingPairs.get(pairKey) && pendingPairs.get(pairKey).socket === socket) {
                pendingPairs.delete(pairKey);
                socket.destroy();
            }
        }, 40000);
        socket.on('close', () => {
            clearTimeout(timer);
            const cur = pendingPairs.get(pairKey);
            if (cur && cur.socket === socket) pendingPairs.delete(pairKey);
        });
    }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/bridge') {
        return handleBridge(req, res, u.searchParams);
    }
    if (u.pathname === '/' || u.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('LemonModz FS20 MP server ok - salas ativas: ' + rooms.size);
    }
    res.writeHead(404); res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/relay') return handleRelayUpgrade(req, socket, head);
    socket.destroy();
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log('LemonModz FS20 MP server ouvindo na porta ' + PORT);
    console.log('Chave de acesso: ' + (ACCESS_KEYS ? 'ATIVADA (' + ACCESS_KEYS.size + ' chave(s))' : 'desativada (livre)'));
});
