const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096 });
app.get('/health', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));

const ROUND_MS = Number(process.env.ROUND_MS) || 30000;
// Stats live in the player's browser, signed so they can't be edited. Set SECRET so ranks survive restarts.
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const RANKS = [[0, '🐣 Rookie'], [5, '🔍 Detective'], [15, '🎭 Trickster'], [30, '🧠 Mastermind'], [60, '👑 Legend']];
const sign = body => crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
const pack = stats => { const body = Buffer.from(JSON.stringify(stats)).toString('base64url'); return `${body}.${sign(body)}`; };
function unpack(token) {
  const [body, mac] = String(token || '').split('.');
  if (body && mac === sign(body)) return JSON.parse(Buffer.from(body, 'base64url'));
  return { wins: 0, streak: 0, best: 0 };
}
function profile(stats) {
  const i = RANKS.findLastIndex(([min]) => stats.wins >= min);
  return { ...stats, rank: RANKS[i][1], next: RANKS[i + 1] ? { name: RANKS[i + 1][1], need: RANKS[i + 1][0] - stats.wins } : null };
}
const sendStats = p => p.emit('stats', { ...profile(p.data.stats), token: pack(p.data.stats) });

let waiting = null;            // one socket waiting for a partner
const reports = new Map();     // ip -> { count, until }

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
// Blocks links, emails, @handles and phone-like numbers. Not foolproof.
const hasContact = s => /(https?:\/\/|www\.|\S+@\S+|(^|\s)@\w{3,}|\b\w+\.(com|net|org|ng|me|io)\b|(\d[\s.\-()]*){7,})/i.test(s);
// Behind a host's proxy every player shares the proxy's address, so reports would hit everyone.
// With TRUST_PROXY=1 we read the client address the proxy appended (the last X-Forwarded-For entry).
const ipOf = s => (process.env.TRUST_PROXY ? String(s.handshake.headers['x-forwarded-for'] || '').split(',').pop().trim() : '') || s.handshake.address;
const banned = ip => (reports.get(ip)?.until || 0) > Date.now();

function send(room, socket, event, data) { room.players.find(p => p !== socket)?.emit(event, data); }

function leave(socket) {
  if (waiting === socket) waiting = null;
  const room = socket.data.room;
  if (!room) return;
  clearTimeout(room.timer);
  send(room, socket, 'left');
  room.players.forEach(p => { p.data.room = null; });
}

function startTurn(room) {
  room.options = null;
  room.truth = null;
  room.players.forEach((p, i) => p.emit('turn', { writer: i === room.writer }));
}

// choice is null when the guesser runs out of time.
function resolve(room, choice) {
  clearTimeout(room.timer);
  const guesser = 1 - room.writer;
  const correct = choice !== null && choice === room.truth;
  const winner = correct ? guesser : room.writer;
  room.scores[winner]++;
  room.chat = true;
  room.players.forEach((p, i) => {
    const s = p.data.stats;
    if (i === winner) { s.wins++; s.streak++; s.best = Math.max(s.best, s.streak); }
    else s.streak = 0;
    sendStats(p);
  });
  room.players.forEach((p, i) => p.emit('result', {
    correct, choice, options: room.options, youGuessed: i === guesser,
    you: room.scores[i], them: room.scores[1 - i],
    theirRank: profile(room.players[1 - i].data.stats).rank,
  }));
  room.writer = guesser;               // swap turns
  startTurn(room);
}

function match(socket) {
  if (!waiting || !waiting.connected || waiting === socket) {
    waiting = socket;
    return socket.emit('waiting');
  }
  const room = { players: [waiting, socket], writer: Math.random() < 0.5 ? 0 : 1, scores: [0, 0], chat: false };
  waiting = null;
  room.players.forEach((p, i) => {
    p.data.room = room;
    p.emit('matched', { theirRank: profile(room.players[1 - i].data.stats).rank });
  });
  startTurn(room);
}

io.on('connection', socket => {
  socket.data.stats = unpack(socket.handshake.auth?.token);
  sendStats(socket);
  let hits = [];
  const tooFast = () => {
    const now = Date.now();
    hits = hits.filter(t => now - t < 5000);
    hits.push(now);
    return hits.length > 12;
  };
  const on = (event, fn) => socket.on(event, data => {
    if (tooFast()) return socket.emit('notice', 'Slow down a little.');
    fn(data || {});
  });
  io.emit('online', io.engine.clientsCount);

  on('find', () => {
    if (banned(ipOf(socket))) return socket.emit('notice', 'You were reported several times. Try again later.');
    leave(socket);
    match(socket);
  });

  // Writer submits 3 statements and says which is true.
  on('options', ({ options, truth }) => {
    const room = socket.data.room;
    if (!room || room.players[room.writer] !== socket || room.options) return;
    if (!Array.isArray(options) || options.length !== 3 || ![0, 1, 2].includes(truth)) return;
    const list = options.map(o => clean(o, 120));
    if (list.some(o => !o)) return socket.emit('notice', 'Fill in all three.');
    if (new Set(list.map(o => o.toLowerCase())).size < 3) return socket.emit('notice', 'Make all three different.');
    if (list.some(hasContact)) return socket.emit('notice', 'No phone numbers, links or handles.');
    const order = [0, 1, 2].sort(() => Math.random() - 0.5);
    room.options = order.map(i => list[i]);
    room.truth = order.indexOf(truth);   // stays on the server, never sent
    socket.emit('sent', room.options);
    send(room, socket, 'guess', room.options);
    room.players.forEach(p => p.emit('timer', ROUND_MS));
    room.timer = setTimeout(() => resolve(room, null), ROUND_MS);
  });

  on('pick', ({ choice }) => {
    const room = socket.data.room;
    if (!room || !room.options || room.players[room.writer] === socket || ![0, 1, 2].includes(choice)) return;
    resolve(room, choice);
  });

  on('chat', ({ text }) => {
    const room = socket.data.room;
    if (!room || !room.chat) return;
    const msg = clean(text, 300);
    if (!msg) return;
    if (hasContact(msg)) return socket.emit('notice', 'Contact details and links are blocked to keep you both anonymous.');
    socket.emit('chat', { mine: true, text: msg });
    send(room, socket, 'chat', { mine: false, text: msg });
  });

  on('report', () => {
    const room = socket.data.room;
    if (!room) return;
    const other = room.players.find(p => p !== socket);
    const ip = ipOf(other);
    const r = reports.get(ip) || { count: 0, until: 0 };
    if (++r.count >= 3) { r.count = 0; r.until = Date.now() + 60 * 60 * 1000; }
    reports.set(ip, r);
    leave(socket);
    socket.emit('reported');
  });

  on('stop', () => leave(socket));
  socket.on('disconnect', () => { leave(socket); io.emit('online', io.engine.clientsCount); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Truth or Bluff running on http://localhost:${PORT}`));
