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

// Round timings (milliseconds). The env overrides are mainly for testing.
const WRITE_MS = Number(process.env.WRITE_MS) || 45000;       // both players write at the same time
const GUESS_MS = Number(process.env.GUESS_MS || process.env.ROUND_MS) || 30000;   // both guess at the same time
const COUNTDOWN_MS = Number(process.env.COUNTDOWN_MS) || 2400; // 3-2-1 before the reveal
const REVEAL_MS = Number(process.env.REVEAL_MS) || 9000;       // time to read the result before the next round
const SKIP_MS = Number(process.env.SKIP_MS) || 2500;

// Stats live in the player's browser, signed so they can't be edited. Set SECRET so ranks survive restarts.
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const RANKS = [[0, '🐣 Rookie'], [10, '🔍 Detective'], [30, '🎭 Trickster'], [60, '🧠 Mastermind'], [120, '👑 Legend']];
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
const both = (room, event, data) => room.players.forEach(p => p.emit(event, data));
function after(room, ms, fn) {
  const t = setTimeout(() => { room.timers.delete(t); fn(); }, ms);
  room.timers.add(t);
}
function clearRoom(room) { room.timers.forEach(clearTimeout); room.timers.clear(); }

function leave(socket) {
  clearTimeout(socket.data.botTimer);
  if (waiting === socket) waiting = null;
  const room = socket.data.room;
  if (!room) return;
  clearRoom(room);
  send(room, socket, 'left');
  room.players.forEach(p => { p.data.room = null; });
}

function endIdle(room) {
  clearRoom(room);
  both(room, 'idle');
  room.players.forEach(p => { p.data.room = null; if (p.isBot) p.emit('left'); });
}

// ---------- A round: both write, both guess, then a shared reveal ----------
function startRound(room) {
  clearRoom(room);
  room.round++;
  room.phase = 'write';
  room.sets = [null, null];      // each: { options: [3 shuffled statements], truth: index }, never sent as-is
  room.picks = [null, null];     // each: { choice, double }
  both(room, 'round', { n: room.round });
  both(room, 'timer', { kind: 'write', ms: WRITE_MS });
  after(room, WRITE_MS, () => {
    if (room.phase !== 'write') return;
    room.phase = 'skipped';
    if (++room.skips >= 3) return endIdle(room);
    both(room, 'skipped', { reason: 'Someone ran out of time writing, so this round was skipped.' });
    after(room, SKIP_MS, () => startRound(room));
  });
}

function submitOptions(room, socket, options, truth) {
  if (!room) return null;
  const i = room.players.indexOf(socket);
  if (i < 0 || room.phase !== 'write' || room.sets[i]) return null;
  if (!Array.isArray(options) || options.length !== 3 || ![0, 1, 2].includes(truth)) return null;
  const list = options.map(o => clean(o, 120));
  if (list.some(o => !o)) return 'Fill in all three.';
  if (new Set(list.map(o => o.toLowerCase())).size < 3) return 'Make all three different.';
  if (list.some(hasContact)) return 'No phone numbers, links or handles.';
  const order = [0, 1, 2].sort(() => Math.random() - 0.5);
  room.sets[i] = { options: order.map(k => list[k]), truth: order.indexOf(truth) };   // truth stays on the server
  socket.emit('wrote');
  room.players[1 - i].emit('theirProgress', { n: 3, locked: true });
  if (room.sets[0] && room.sets[1]) startGuess(room);
  return null;
}

function startGuess(room) {
  clearRoom(room);
  room.phase = 'guess';
  room.players.forEach((p, i) => p.emit('guess', { options: room.sets[1 - i].options }));
  both(room, 'timer', { kind: 'guess', ms: GUESS_MS });
  after(room, GUESS_MS, () => reveal(room));
}

function submitPick(room, socket, choice, double) {
  if (!room) return;
  const i = room.players.indexOf(socket);
  if (i < 0 || room.phase !== 'guess' || room.picks[i] || ![0, 1, 2].includes(choice)) return;
  room.picks[i] = { choice, double: !!double };
  room.players[1 - i].emit('theirLocked');
  if (room.picks[0] && room.picks[1]) reveal(room);
}

function reveal(room) {
  if (room.phase !== 'guess') return;
  room.phase = 'countdown';
  clearRoom(room);
  both(room, 'countdown', { ms: COUNTDOWN_MS });
  after(room, COUNTDOWN_MS, () => finishRound(room));
}

// Points: spot their truth = +1 (+2 if you doubled down). If you fail to spot it, THEY earn +1 for fooling you
// (+2 if you had doubled down). Streak = rounds in a row where you spotted the truth. The truth is never revealed.
function finishRound(room) {
  if (!room.picks[0] && !room.picks[1]) {
    room.phase = 'skipped';
    if (++room.skips >= 3) return endIdle(room);
    both(room, 'skipped', { reason: 'Nobody guessed in time, so this round was skipped.' });
    return after(room, SKIP_MS, () => startRound(room));
  }
  room.skips = 0;
  room.chat = true;
  room.phase = 'reveal';
  const spotted = [0, 1].map(i => !!room.picks[i] && room.picks[i].choice === room.sets[1 - i].truth);
  const pts = [0, 0];
  [0, 1].forEach(i => {
    const bonus = room.picks[i]?.double ? 2 : 1;
    if (spotted[i]) pts[i] += bonus; else pts[1 - i] += bonus;
  });
  room.players.forEach((p, i) => {
    const s = p.data.stats;
    s.wins += pts[i];
    if (spotted[i]) { s.streak++; s.best = Math.max(s.best, s.streak); } else s.streak = 0;
    room.scores[i] += pts[i];
    sendStats(p);
  });
  room.players.forEach((p, i) => {
    const j = 1 - i, mine = room.picks[i], theirs = room.picks[j];
    p.emit('reveal', {
      youSpotted: spotted[i], youTimedOut: !mine, youDoubled: !!mine?.double, yourPick: mine ? mine.choice : null,
      theirOptions: room.sets[j].options,
      theySpotted: spotted[j], theyTimedOut: !theirs, theyDoubled: !!theirs?.double, theirPick: theirs ? theirs.choice : null,
      yourOptions: room.sets[i].options,
      pointsYou: pts[i], pointsThem: pts[j], you: room.scores[i], them: room.scores[j],
      theirRank: rankOf(room.players[j]),
    });
  });
  both(room, 'timer', { kind: 'next', ms: REVEAL_MS });
  after(room, REVEAL_MS, () => startRound(room));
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
// Chosen by (bot spotted yours?, you spotted theirs?)
const REACT = {
  'true,false': ['too easy 😎', 'i knew it', 'lucky guess honestly'],
  'false,true': ['wow you are good', 'ok how did you know 😳', 'noooo how'],
  'true,true': ['we both got it 😂', 'great minds 😏'],
  'false,false': ['we both got fooled 😂', 'ok that was good', 'nobody wins that one'],
};
const REPLIES = ['haha yeah', 'fair 😂', 'lol', 'ready for the next one?', 'this game is addictive', 'okay okay 😅'];

function makeBot() {
  const wins = Math.floor(Math.random() ** 2 * 80);
  let unused = [];
  const nextTriple = () => {
    if (!unused.length) unused = TRIPLES.map((_, i) => i).sort(() => Math.random() - 0.5);
    return TRIPLES[unused.pop()];
  };
  const timers = new Set();
  let lastSay = 0;
  const bot = {
    isBot: true, connected: true,
    data: { stats: { wins, streak: 0, best: Math.floor(wins / 4) }, room: null },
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
    if (event === 'round') {
      // Write like a person: show progress, then lock in.
      const t1 = 3000 + Math.random() * 3000, t2 = t1 + 3000 + Math.random() * 2000, t3 = t2 + 2500 + Math.random() * 3500;
      const live = () => bot.data.room === room && room.phase === 'write';
      later(() => live() && send(room, bot, 'theirProgress', { n: 1, locked: false }), t1, t1);
      later(() => live() && send(room, bot, 'theirProgress', { n: 2, locked: false }), t2, t2);
      later(() => { if (live()) submitOptions(room, bot, nextTriple(), Math.floor(Math.random() * 3)); }, t3, t3);
    }
    if (event === 'guess') {
      const lo = Math.min(5000, GUESS_MS * 0.3), hi = Math.max(lo + 500, Math.min(20000, GUESS_MS * 0.7));
      later(() => {
        if (bot.data.room !== room || room.phase !== 'guess') return;
        const truth = room.sets[1 - room.players.indexOf(bot)].truth;
        const choice = Math.random() < BOT_ACCURACY ? truth : pick([0, 1, 2].filter(i => i !== truth));
        submitPick(room, bot, choice, Math.random() < 0.15);
      }, lo, hi);
    }
    if (event === 'reveal' && Math.random() < 0.55) {
      const text = pick(REACT[`${data.youSpotted},${data.theySpotted}`]);
      later(() => say(room, text), 1500, 4000);
    }
    if (event === 'chat' && Math.random() < 0.5 && Date.now() - lastSay > 8000) later(() => say(room, pick(REPLIES)), 1500, 4000);
  }
  return bot;
}

function startRoom(a, b) {
  const room = {
    players: [a, b], scores: [0, 0], round: 0, phase: 'idle', sets: [null, null], picks: [null, null],
    skips: 0, chat: false, timers: new Set(),
  };
  console.log(a.isBot || b.isBot ? 'match: human vs bot' : 'match: human vs human');
  room.players.forEach((p, i) => {
    p.data.room = room;
    p.emit('matched', { theirRank: rankOf(room.players[1 - i]) });
  });
  startRound(room);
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
  const on = (event, fn, free) => socket.on(event, data => {
    if (!free && tooFast()) return socket.emit('notice', 'Slow down a little.');
    fn(data || {});
  });
  io.emit('online', io.engine.clientsCount);

  on('find', () => {
    if (banned(ipOf(socket))) return socket.emit('notice', 'You were reported several times. Try again later.');
    leave(socket);
    match(socket);
  });

  // Each player submits 3 statements and says which is true, while the other does the same.
  on('options', ({ options, truth }) => {
    const error = submitOptions(socket.data.room, socket, options, truth);
    if (error) socket.emit('notice', error);
  });

  // Only a count (0 to 3) of filled boxes is shared, never the text.
  on('progress', ({ n }) => {
    const room = socket.data.room;
    const i = room ? room.players.indexOf(socket) : -1;
    if (i < 0 || room.phase !== 'write' || room.sets[i] || ![0, 1, 2, 3].includes(n)) return;
    room.players[1 - i].emit('theirProgress', { n, locked: false });
  }, true);

  on('pick', ({ choice, double }) => submitPick(socket.data.room, socket, choice, double));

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