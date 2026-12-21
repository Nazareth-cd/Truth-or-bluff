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
  clearTimeout(socket.data.botTimer);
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
    theirRank: rankOf(room.players[1 - i]),
  }));
  room.writer = guesser;               // swap turns
  startTurn(room);
}

// ---------- Practice bots ----------
// Real strangers always come first. A lone player only gets a bot after a short wait, and the wait grows
// as more people are online. Bots stop completely once BOT_MAX_ONLINE real players are connected.
// BOTS=0 turns them off. BOT_LABEL=1 shows "bot" next to their rank. BOT_SPEED is for testing only.
const BOTS_ON = process.env.BOTS !== '0';
const BOT_MAX_ONLINE = Number(process.env.BOT_MAX_ONLINE) || 40;
const BOT_LABEL = process.env.BOT_LABEL === '1';
const BOT_ACCURACY = 0.4;                       // chance a bot spots the truth (random guessing is 0.33)
const SPEED = Number(process.env.BOT_SPEED) || 1;
const botsWanted = () => BOTS_ON && io.engine.clientsCount < BOT_MAX_ONLINE;
const botWait = () => SPEED * Math.min(12000, 3000 + 1000 * Math.max(0, io.engine.clientsCount - 1));
const rankOf = p => profile(p.data.stats).rank + (p.isBot && BOT_LABEL ? ' 🤖 bot' : '');
const pick = list => list[Math.floor(Math.random() * list.length)];

const TRIPLES = [
  ['I got stuck in a lift for over an hour once', 'I have never eaten pizza', 'I have been to three different countries'],
  ['I can wiggle my ears', 'I once won a spelling bee', 'I broke my arm falling off a swing'],
  ['I sleep with a light on', 'I have a pet parrot that talks', 'I once ran a full marathon'],
  ['I can juggle three oranges', 'I am scared of balloons', 'I have never watched a Disney movie'],
  ['I once ate a whole watermelon by myself', 'I met a famous musician in a shop once', 'I can solve a Rubik\'s cube'],
  ['I cried at the last movie I watched', 'I can cook jollof rice better than my mum', 'I have never been stung by a bee'],
  ['I fell asleep during an exam once', 'I know how to ride a unicycle', 'I have a scar shaped like a star'],
  ['I have gone swimming in the sea at night', 'I once got lost in a market for hours', 'I can speak a little Japanese'],
  ['My first phone was a Nokia brick', 'I have read every Harry Potter book twice', 'I have never missed a day of school'],
  ['I once forgot my own birthday', 'I can play the piano by ear', 'I have climbed a mountain at sunrise'],
  ['I collect old coins', 'I am afraid of ducks', 'I once caught a fish with my bare hands'],
  ['I laughed so hard once that I fell off a chair', 'I have never had a cavity', 'I can draw a perfect circle freehand'],
  ['I hated a haircut so much I wore a cap for a month', 'I have a black belt in karate', 'I have never been on a bus'],
  ['I like pineapple on pizza', 'I once sang in front of a huge crowd', 'I can touch my nose with my tongue'],
  ['I ate pepper soup so hot I sweated for an hour', 'I have never been sick on a trip', 'I have fed a monkey by hand'],
  ['I talk to myself while cooking', 'I once saw a shooting star and made a wish', 'I am oddly afraid of escalators'],
  ['I stayed up all night to watch a football match', 'I have never lost a bet', 'I once rode a horse on a beach'],
  ['I can say the alphabet backwards', 'I have been on TV once', 'I broke my phone screen three times in one month'],
  ['Something I ordered online arrived broken twice in a row', 'I have never taken a selfie', 'I planted a tree that is still alive'],
  ['I got locked out of my house in my pyjamas', 'I have a favourite spoon', 'I can hold my breath for two minutes'],
  ['I once walked into a glass door', 'I have never eaten rice', 'I can name every planet in order'],
  ['I won a trophy for dancing', 'I found money on the road once and gave it back', 'I hate the smell of fresh paint'],
  ['I once travelled two days by road for a wedding', 'I have a pen pal in another country', 'I have never been caught in the rain'],
  ['I ruined my own surprise party by guessing it', 'I own two left shoes from different pairs', 'I can bake a cake without a recipe'],
];
const REACT = {
  botRight: ['too easy 😎', 'i knew it', 'lucky guess honestly'],
  botWrong: ['noooo how', 'ahh you got me', 'ok that was good'],
  humanRight: ['wow you are good', 'ok how did you know 😳'],
  humanWrong: ['hehe fooled you', 'you really believed that one? 😂'],
};
const REPLIES = ['haha yeah', 'fair 😂', 'lol', 'ready for the next one?', 'this game is addictive', 'okay okay 😅'];

function makeBot() {
  const wins = Math.floor(Math.random() ** 2 * 40);
  const unused = TRIPLES.map((_, i) => i).sort(() => Math.random() - 0.5);
  const timers = new Set();
  let lastSay = 0;
  const bot = {
    isBot: true, connected: true,
    data: { stats: { wins, streak: 0, best: Math.floor(wins / 3) }, room: null },
    emit(event, data) { react(event, data); },
  };
  const later = (fn, min, max) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, SPEED * (min + Math.random() * (max - min)));
    timers.add(t);
  };
  const say = (room, text) => {
    if (bot.data.room !== room || !room.chat) return;
    lastSay = Date.now();
    send(room, bot, 'chat', { mine: false, text });
  };
  function react(event, data) {
    const room = bot.data.room;
    if (event === 'left') { timers.forEach(clearTimeout); timers.clear(); return; }
    if (event === 'turn' && data.writer) {
      later(() => {
        if (bot.data.room !== room) return;
        const t = TRIPLES[unused.length ? unused.pop() : 0];
        submitOptions(room, bot, t, Math.floor(Math.random() * 3));
      }, 6000, 14000);
    }
    if (event === 'guess') {
      const lo = Math.min(5000, ROUND_MS * 0.3), hi = Math.max(lo + 500, Math.min(20000, ROUND_MS * 0.7));
      later(() => {
        if (bot.data.room !== room || !room.options) return;
        const t = room.truth;
        submitPick(room, bot, Math.random() < BOT_ACCURACY ? t : pick([0, 1, 2].filter(i => i !== t)));
      }, lo, hi);
    }
    if (event === 'result' && Math.random() < 0.55) {
      const text = data.choice === null ? 'too slow 😂'
        : pick(data.youGuessed ? (data.correct ? REACT.botRight : REACT.botWrong) : (data.correct ? REACT.humanRight : REACT.humanWrong));
      later(() => say(room, text), 1500, 4000);
    }
    if (event === 'chat' && Math.random() < 0.5 && Date.now() - lastSay > 8000) later(() => say(room, pick(REPLIES)), 1500, 4000);
  }
  return bot;
}

function submitOptions(room, socket, options, truth) {
  if (!room || room.players[room.writer] !== socket || room.options) return null;
  if (!Array.isArray(options) || options.length !== 3 || ![0, 1, 2].includes(truth)) return null;
  const list = options.map(o => clean(o, 120));
  if (list.some(o => !o)) return 'Fill in all three.';
  if (new Set(list.map(o => o.toLowerCase())).size < 3) return 'Make all three different.';
  if (list.some(hasContact)) return 'No phone numbers, links or handles.';
  const order = [0, 1, 2].sort(() => Math.random() - 0.5);
  room.options = order.map(i => list[i]);
  room.truth = order.indexOf(truth);   // stays on the server, never sent
  socket.emit('sent', room.options);
  send(room, socket, 'guess', room.options);
  room.players.forEach(p => p.emit('timer', ROUND_MS));
  room.timer = setTimeout(() => resolve(room, null), ROUND_MS);
  return null;
}

function submitPick(room, socket, choice) {
  if (!room || !room.options || room.players[room.writer] === socket || ![0, 1, 2].includes(choice)) return;
  resolve(room, choice);
}

function startRoom(a, b) {
  const room = { players: [a, b], writer: Math.random() < 0.5 ? 0 : 1, scores: [0, 0], chat: false };
  console.log(a.isBot || b.isBot ? 'match: human vs bot' : 'match: human vs human');
  room.players.forEach((p, i) => {
    p.data.room = room;
    p.emit('matched', { theirRank: rankOf(room.players[1 - i]) });
  });
  startTurn(room);
}

function match(socket) {
  if (waiting && waiting !== socket && waiting.connected) {
    const other = waiting;
    waiting = null;
    clearTimeout(other.data.botTimer);
    return startRoom(other, socket);
  }
  waiting = socket;
  socket.emit('waiting');
  if (botsWanted()) {
    socket.data.botTimer = setTimeout(() => {
      if (waiting !== socket || !socket.connected) return;
      waiting = null;
      startRoom(socket, makeBot());
    }, botWait());
  }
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
    const error = submitOptions(socket.data.room, socket, options, truth);
    if (error) socket.emit('notice', error);
  });

  on('pick', ({ choice }) => {
    submitPick(socket.data.room, socket, choice);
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
    if (!other.isBot) {
      const ip = ipOf(other);
      const r = reports.get(ip) || { count: 0, until: 0 };
      if (++r.count >= 3) { r.count = 0; r.until = Date.now() + 60 * 60 * 1000; }
      reports.set(ip, r);
    }
    leave(socket);
    socket.emit('reported');
  });

  on('stop', () => leave(socket));
  socket.on('disconnect', () => { leave(socket); io.emit('online', io.engine.clientsCount); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Truth or Bluff running on http://localhost:${PORT}`));